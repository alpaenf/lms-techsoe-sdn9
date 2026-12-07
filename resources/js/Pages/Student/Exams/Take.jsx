import React, { useState, useEffect, useCallback, useRef } from 'react';
import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import { Head, router } from '@inertiajs/react';
import axios from 'axios';
import { 
    Clock, 
    Save,
    Send,
    AlertTriangle,
    CheckCircle2,
    ChevronLeft,
    ChevronRight,
    X,
    ShieldAlert,
    Wifi,
    WifiOff,
    Download,
    RefreshCw
} from 'lucide-react';
import QuestionContentRenderer from '@/Components/QuestionContentRenderer';
import {
    loadAttemptState,
    saveAttemptState,
    clearAttemptState,
    registerExamServiceWorker,
} from '@/utils/examOfflineStore';

export default function TakeExam({ auth, attempt, exam, questions = [], answers = {}, time_remaining, asset_urls = [] }) {
    const userId = auth?.user?.id || 'anon';
    const [currentQuestionIndex, setCurrentQuestionIndex] = useState(0);
    const [studentAnswers, setStudentAnswers] = useState({});
    const [timeLeft, setTimeLeft] = useState(time_remaining);
    const [saveStatus, setSaveStatus] = useState('idle'); // 'idle' | 'saving' | 'saved' | 'pending' | 'offline' | 'busy'
    const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
    const [dirtyIds, setDirtyIds] = useState([]);
    const [syncedIds, setSyncedIds] = useState([]);
    const [isFinalizedOffline, setIsFinalizedOffline] = useState(false);
    const [offlineFinishedAt, setOfflineFinishedAt] = useState(null);
    const [offlineAutoSubmitFlag, setOfflineAutoSubmitFlag] = useState(false);
    const [offlineRetryError, setOfflineRetryError] = useState('');

    // In-page modal states (No browser alerts / confirms)
    const [showSubmitModal, setShowSubmitModal] = useState(false);
    const [showFiveMinWarning, setShowFiveMinWarning] = useState(false);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [lightboxImage, setLightboxImage] = useState(null);

    const answersRef = useRef(studentAnswers);
    answersRef.current = studentAnswers;
    const dirtyIdsRef = useRef(new Set());
    const syncedIdsRef = useRef(new Set());
    const lastSyncAtRef = useRef(Date.now());
    const syncInFlightRef = useRef(false);
    const autoSubmittedRef = useRef(false);
    const warnedFiveMinRef = useRef(false);
    const finalizedOfflineRef = useRef(false);
    const targetEndMsRef = useRef(Date.now() + Math.max(0, Number(time_remaining || 0)) * 1000);
    const retryDelayMsRef = useRef(5000);
    const retryTimerRef = useRef(null);
    const debounceTimerRef = useRef(null);

    const currentQuestion = questions[currentQuestionIndex];

    const syncSetsToState = useCallback(() => {
        setDirtyIds(Array.from(dirtyIdsRef.current));
        setSyncedIds(Array.from(syncedIdsRef.current));
    }, []);

    const persistLocal = useCallback((finalized = finalizedOfflineRef.current, finishedAt = offlineFinishedAt, isAuto = offlineAutoSubmitFlag) => {
        saveAttemptState(userId, attempt.id, {
            answersMap: answersRef.current,
            dirtyIds: Array.from(dirtyIdsRef.current),
            syncedIds: Array.from(syncedIdsRef.current),
            isFinalizedOffline: finalized,
            clientFinishedAt: finishedAt,
            isAutoSubmit: isAuto,
        });
    }, [userId, attempt.id, offlineFinishedAt, offlineAutoSubmitFlag]);

    const postWithCsrfRefresh = useCallback(async (url, payload) => {
        try {
            return await axios.post(url, payload, {
                headers: { Accept: 'application/json' },
            });
        } catch (err) {
            if (err?.response?.status === 419) {
                const pingRes = await axios.get(route('session.ping'));
                if (pingRes?.data?.csrf_token) {
                    axios.defaults.headers.common['X-CSRF-TOKEN'] = pingRes.data.csrf_token;
                }
                return await axios.post(url, payload, {
                    headers: { Accept: 'application/json' },
                });
            }
            throw err;
        }
    }, []);

    const buildAllAnswersPayload = useCallback(() => {
        return questions.map((q) => ({
            question_id: q.id,
            answer_text: answersRef.current[q.id] ?? '',
        }));
    }, [questions]);

    const submitAllAnswers = useCallback(async (isAuto = false, finishedAtOverride = null) => {
        if (isSubmitting) return;
        setIsSubmitting(true);
        setOfflineRetryError('');

        const finishedAt = finishedAtOverride || offlineFinishedAt || new Date().toISOString();
        const wasOffline = !navigator.onLine || finalizedOfflineRef.current;

        try {
            const res = await postWithCsrfRefresh(route('student.exams.submit', attempt.id), {
                answers: buildAllAnswersPayload(),
                client_finished_at: finishedAt,
                is_offline_submission: wasOffline,
                is_auto_submit: isAuto,
            });

            await clearAttemptState(userId, attempt.id);
            const redirectUrl = res?.data?.redirect_url || route('student.exams.result', attempt.id);
            router.visit(redirectUrl);
        } catch (err) {
            finalizedOfflineRef.current = true;
            setIsFinalizedOffline(true);
            setOfflineFinishedAt(finishedAt);
            setOfflineAutoSubmitFlag(isAuto);
            setShowSubmitModal(false);
            setOfflineRetryError(
                !navigator.onLine
                    ? 'Perangkat sedang offline. Jawaban Anda aman di perangkat dan akan dikirim otomatis saat sinyal kembali.'
                    : 'Server sedang sibuk. Sistem akan mencoba mengirim ulang jawaban Anda secara otomatis.'
            );
            saveAttemptState(userId, attempt.id, {
                answersMap: answersRef.current,
                dirtyIds: Array.from(dirtyIdsRef.current),
                syncedIds: Array.from(syncedIdsRef.current),
                isFinalizedOffline: true,
                clientFinishedAt: finishedAt,
                isAutoSubmit: isAuto,
            });
            setIsSubmitting(false);
        }
    }, [isSubmitting, offlineFinishedAt, postWithCsrfRefresh, attempt.id, buildAllAnswersPayload, userId]);

    const flushDirtyQueue = useCallback(async () => {
        if (finalizedOfflineRef.current || syncInFlightRef.current || dirtyIdsRef.current.size === 0) {
            return;
        }

        if (typeof navigator !== 'undefined' && !navigator.onLine) {
            setSaveStatus('offline');
            return;
        }

        const batchIds = Array.from(dirtyIdsRef.current);
        const sentSnapshot = {};
        const answersPayload = batchIds.map((qId) => {
            const val = answersRef.current[qId] ?? '';
            sentSnapshot[qId] = val;
            return {
                question_id: Number(qId),
                answer_text: val,
            };
        });

        syncInFlightRef.current = true;
        setSaveStatus('saving');

        try {
            await postWithCsrfRefresh(route('student.exams.sync-batch', attempt.id), {
                answers: answersPayload,
            });

            batchIds.forEach((qId) => {
                const numId = Number(qId);
                if ((answersRef.current[numId] ?? '') === sentSnapshot[qId]) {
                    dirtyIdsRef.current.delete(numId);
                    syncedIdsRef.current.add(numId);
                }
            });

            lastSyncAtRef.current = Date.now();
            retryDelayMsRef.current = 5000;
            syncSetsToState();
            persistLocal();
            setSaveStatus(dirtyIdsRef.current.size > 0 ? 'pending' : 'saved');
        } catch (err) {
            const status = err?.response?.status;
            if (status === 409 && err?.response?.data?.redirect_url) {
                await clearAttemptState(userId, attempt.id);
                router.visit(err.response.data.redirect_url);
                return;
            }
            if (err?.response?.data?.auto_submitted) {
                await clearAttemptState(userId, attempt.id);
                router.visit(route('student.exams.result', attempt.id));
                return;
            }

            setSaveStatus(navigator.onLine ? 'busy' : 'offline');

            if (retryTimerRef.current) {
                clearTimeout(retryTimerRef.current);
            }
            const delay = retryDelayMsRef.current;
            retryDelayMsRef.current = Math.min(60000, delay * 2);
            retryTimerRef.current = setTimeout(() => {
                flushDirtyQueue();
            }, delay);
        } finally {
            syncInFlightRef.current = false;
        }
    }, [attempt.id, persistLocal, postWithCsrfRefresh, syncSetsToState, userId]);

    // Initialize Service Worker & hydrate IndexedDB + server answers
    useEffect(() => {
        let mounted = true;
        registerExamServiceWorker(asset_urls);

        const serverAnswers = {};
        const serverSynced = new Set();
        Object.keys(answers || {}).forEach((qId) => {
            const numId = Number(qId);
            const txt = answers[qId]?.answer_text || '';
            serverAnswers[numId] = txt;
            if (String(txt).trim() !== '' && txt !== '[]' && txt !== '{}') {
                serverSynced.add(numId);
            }
        });

        loadAttemptState(userId, attempt.id).then((localState) => {
            if (!mounted) return;

            const merged = { ...serverAnswers };
            const dirtySet = new Set();

            if (localState && localState.answersMap) {
                const localDirty = Array.isArray(localState.dirtyIds) ? localState.dirtyIds.map(Number) : [];
                localDirty.forEach((qId) => {
                    if (Object.prototype.hasOwnProperty.call(localState.answersMap, qId)) {
                        merged[qId] = localState.answersMap[qId];
                        dirtySet.add(qId);
                        serverSynced.delete(qId);
                    }
                });

                if (localState.isFinalizedOffline) {
                    Object.keys(localState.answersMap).forEach((qId) => {
                        merged[Number(qId)] = localState.answersMap[qId];
                    });
                    finalizedOfflineRef.current = true;
                    setIsFinalizedOffline(true);
                    setOfflineFinishedAt(localState.clientFinishedAt || new Date().toISOString());
                    setOfflineAutoSubmitFlag(Boolean(localState.isAutoSubmit));
                }
            }

            answersRef.current = merged;
            dirtyIdsRef.current = dirtySet;
            syncedIdsRef.current = serverSynced;
            setStudentAnswers(merged);
            syncSetsToState();

            if (dirtySet.size > 0) {
                setSaveStatus(navigator.onLine ? 'pending' : 'offline');
                flushDirtyQueue();
            } else if (serverSynced.size > 0) {
                setSaveStatus('saved');
            }
        });

        return () => {
            mounted = false;
        };
    }, [answers, asset_urls, attempt.id, userId, syncSetsToState, flushDirtyQueue]);

    // Online / Offline listeners + auto-flush
    useEffect(() => {
        const handleOnline = () => {
            setIsOnline(true);
            retryDelayMsRef.current = 5000;
            if (finalizedOfflineRef.current) {
                submitAllAnswers(offlineAutoSubmitFlag, offlineFinishedAt);
            } else {
                flushDirtyQueue();
            }
        };

        const handleOffline = () => {
            setIsOnline(false);
            setSaveStatus('offline');
        };

        window.addEventListener('online', handleOnline);
        window.addEventListener('offline', handleOffline);

        return () => {
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('offline', handleOffline);
        };
    }, [flushDirtyQueue, submitAllAnswers, offlineAutoSubmitFlag, offlineFinishedAt]);

    // Periodic flush (every 35s) ONLY when dirtyIds > 0, or retry every 12s when finalized offline
    useEffect(() => {
        const interval = setInterval(() => {
            if (finalizedOfflineRef.current) {
                if (navigator.onLine && !isSubmitting) {
                    submitAllAnswers(offlineAutoSubmitFlag, offlineFinishedAt);
                }
            } else if (dirtyIdsRef.current.size > 0) {
                flushDirtyQueue();
            }
        }, finalizedOfflineRef.current ? 12000 : 35000);

        return () => clearInterval(interval);
    }, [flushDirtyQueue, submitAllAnswers, isSubmitting, offlineAutoSubmitFlag, offlineFinishedAt, isFinalizedOffline]);

    // Monotonic timer countdown (runs once, never recreated every second)
    useEffect(() => {
        const updateTimer = () => {
            if (finalizedOfflineRef.current) return;
            const remaining = Math.max(0, Math.ceil((targetEndMsRef.current - Date.now()) / 1000));
            setTimeLeft(remaining);

            if (remaining <= 300 && remaining > 0 && !warnedFiveMinRef.current) {
                warnedFiveMinRef.current = true;
                setShowFiveMinWarning(true);
            }

            if (remaining <= 0 && !autoSubmittedRef.current) {
                autoSubmittedRef.current = true;
                submitAllAnswers(true, new Date().toISOString());
            }
        };

        updateTimer();
        const timer = setInterval(updateTimer, 1000);
        return () => clearInterval(timer);
    }, [submitAllAnswers]);

    const markDirtyAndScheduleSync = useCallback((questionId, value, immediate = false) => {
        const numId = Number(questionId);
        const nextAnswers = { ...answersRef.current, [numId]: value };
        answersRef.current = nextAnswers;
        setStudentAnswers(nextAnswers);

        dirtyIdsRef.current.add(numId);
        syncedIdsRef.current.delete(numId);
        syncSetsToState();
        persistLocal();

        setSaveStatus(navigator.onLine ? 'pending' : 'offline');

        if (debounceTimerRef.current) {
            clearTimeout(debounceTimerRef.current);
        }
        debounceTimerRef.current = setTimeout(() => {
            flushDirtyQueue();
        }, immediate ? 1200 : 3000);
    }, [flushDirtyQueue, persistLocal, syncSetsToState]);

    const handleAnswerChange = (questionId, value) => {
        const isMc = currentQuestion?.question_type === 'multiple_choice';
        markDirtyAndScheduleSync(questionId, value, isMc);
    };

    // Helpers untuk PGK MCMA (Kotak Centang)
    const getMcmaSelected = (qId) => {
        const val = studentAnswers[qId];
        if (!val) return [];
        if (Array.isArray(val)) return val;
        try {
            const parsed = JSON.parse(val);
            return Array.isArray(parsed) ? parsed : [];
        } catch (e) {
            return val ? [val] : [];
        }
    };

    const toggleMcmaOption = (qId, key) => {
        const currentList = getMcmaSelected(qId);
        const updated = currentList.includes(key)
            ? currentList.filter(k => k !== key)
            : [...currentList, key];
        const serialized = updated.length > 0 ? JSON.stringify(updated) : '';
        markDirtyAndScheduleSync(qId, serialized, true);
    };

    // Helpers untuk PGK Kategori (Tabel Benar / Salah)
    const getKategoriMap = (qId) => {
        const val = studentAnswers[qId];
        if (!val) return {};
        if (typeof val === 'object' && !Array.isArray(val) && val !== null) return val;
        try {
            const parsed = JSON.parse(val);
            return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
        } catch (e) {
            return {};
        }
    };

    const setKategoriRowChoice = (qId, rowId, category) => {
        const currentMap = getKategoriMap(qId);
        const updated = { ...currentMap, [rowId]: category };
        const serialized = JSON.stringify(updated);
        markDirtyAndScheduleSync(qId, serialized, true);
    };

    const handleInputBlur = () => {
        if (dirtyIdsRef.current.size > 0) {
            flushDirtyQueue();
        }
    };

    const formatTime = (seconds) => {
        const hours = Math.floor(seconds / 3600);
        const minutes = Math.floor((seconds % 3600) / 60);
        const secs = seconds % 60;
        
        if (hours > 0) {
            return `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        }
        return `${minutes}:${String(secs).padStart(2, '0')}`;
    };

    const handleConfirmSubmit = () => {
        if (isSubmitting) return;
        submitAllAnswers(false, new Date().toISOString());
    };

    const goToQuestion = (index) => {
        if (dirtyIdsRef.current.size >= 3 || (dirtyIdsRef.current.size > 0 && Date.now() - lastSyncAtRef.current >= 15000)) {
            flushDirtyQueue();
        }
        setCurrentQuestionIndex(index);
    };

    const downloadBackupJson = () => {
        const payload = {
            attempt_id: attempt.id,
            exam_id: exam.id,
            exam_title: exam.title,
            student_name: auth?.user?.name,
            client_finished_at: offlineFinishedAt || new Date().toISOString(),
            answers: buildAllAnswersPayload(),
        };
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `backup_ujian_${exam.id}_attempt_${attempt.id}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    };

    const goNext = () => {
        if (currentQuestionIndex < questions.length - 1) {
            goToQuestion(currentQuestionIndex + 1);
        }
    };

    const goPrev = () => {
        if (currentQuestionIndex > 0) {
            goToQuestion(currentQuestionIndex - 1);
        }
    };

    const isAnswered = (qId) => {
        const val = studentAnswers[qId];
        if (!val || !String(val).trim()) return false;
        if (val === '[]' || val === '{}') return false;

        const q = questions.find(item => item.id === Number(qId));
        if (q && q.question_type === 'pgk_kategori') {
            const rows = q.options?.rows || [];
            if (rows.length === 0) return true;
            try {
                const parsed = typeof val === 'object' ? val : JSON.parse(val);
                if (typeof parsed !== 'object' || parsed === null) return false;
                return rows.every(r => parsed[r.id] && String(parsed[r.id]).trim());
            } catch (e) {
                return false;
            }
        }
        return true;
    };

    const answeredCount = questions.filter(q => isAnswered(q.id)).length;
    const unansweredCount = questions.length - answeredCount;

    // Timer color based on remaining time
    const getTimerColor = () => {
        if (timeLeft > 600) return 'text-emerald-700 bg-emerald-50 border-emerald-300';
        if (timeLeft > 300) return 'text-orange-700 bg-orange-50 border-orange-300';
        return 'text-red-700 bg-red-50 border-red-300 animate-pulse';
    };

    return (
        <AuthenticatedLayout
            hideHeaderPolling={true}
            header={
                <div className="flex items-center justify-between">
                    <div>
                        <h2 className="text-xl font-bold text-slate-900 leading-tight">
                            {exam.title}
                        </h2>
                        <p className="text-xs text-slate-500 font-medium mt-0.5">
                            {exam.subject?.name} • Percobaan #{attempt.attempt_number}
                        </p>
                    </div>

                    <div className={`flex items-center px-4 py-2 rounded-2xl text-sm font-extrabold border-2 shadow-sm ${getTimerColor()}`}>
                        <Clock className="w-5 h-5 mr-2" />
                        <span>{formatTime(timeLeft)}</span>
                    </div>
                </div>
            }
        >
            <Head title={`Kerjakan: ${exam.title}`} />

            <div className="max-w-7xl mx-auto space-y-4">
                {/* 5-minute warning banner (in-page notification, no alert) */}
                {showFiveMinWarning && (
                    <div className="bg-amber-50 border border-amber-300 rounded-2xl p-4 flex items-center justify-between text-xs text-amber-900 shadow-sm animate-fade-in">
                        <div className="flex items-center gap-2.5 font-bold">
                            <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
                            <span>Perhatian: Waktu pengerjaan ujian tersisa kurang dari 5 menit! Periksa kembali jawaban Anda.</span>
                        </div>
                        <button
                            type="button"
                            onClick={() => setShowFiveMinWarning(false)}
                            className="text-amber-600 hover:text-amber-800 p-1"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                )}

                <div className="grid grid-cols-1 lg:grid-cols-4 gap-6">
                    {/* Main Content - Questions */}
                    <div className="lg:col-span-3 space-y-4">
                        {/* Progress Bar & Status */}
                        <div className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="flex-1">
                                <div className="flex items-center justify-between mb-1.5 text-xs font-bold text-slate-600">
                                    <span>Progres: {answeredCount} dari {questions.length} soal dijawab</span>
                                    <span>{Math.round((answeredCount / (questions.length || 1)) * 100)}%</span>
                                </div>
                                <div className="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
                                    <div 
                                        className="bg-[#800020] h-2 rounded-full transition-all duration-300"
                                        style={{ width: `${(answeredCount / (questions.length || 1)) * 100}%` }}
                                    />
                                </div>
                            </div>

                            {/* Auto-save & network status indicator */}
                            <div className="flex items-center gap-2 text-xs font-semibold shrink-0">
                                <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                    isOnline ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                                }`}>
                                    {isOnline ? <Wifi className="w-3 h-3 mr-1" /> : <WifiOff className="w-3 h-3 mr-1" />}
                                    {isOnline ? 'Online' : 'Offline'}
                                </span>
                                {saveStatus === 'saving' && (
                                    <span className="text-amber-600 flex items-center">
                                        <Save className="w-3.5 h-3.5 mr-1 animate-spin" />
                                        Menyimpan ke server...
                                    </span>
                                )}
                                {saveStatus === 'saved' && (
                                    <span className="text-emerald-600 flex items-center">
                                        <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
                                        Tersimpan di server
                                    </span>
                                )}
                                {saveStatus === 'pending' && (
                                    <span className="text-amber-600 flex items-center">
                                        <Save className="w-3.5 h-3.5 mr-1" />
                                        {dirtyIds.length} tersimpan di HP
                                    </span>
                                )}
                                {saveStatus === 'offline' && (
                                    <span className="text-amber-700 flex items-center">
                                        <AlertTriangle className="w-3.5 h-3.5 mr-1" />
                                        Mode Offline ({dirtyIds.length} menunggu sinyal)
                                    </span>
                                )}
                                {saveStatus === 'busy' && (
                                    <span className="text-rose-600 flex items-center">
                                        <AlertTriangle className="w-3.5 h-3.5 mr-1" />
                                        Server sibuk • Coba ulang otomatis
                                    </span>
                                )}
                                {saveStatus === 'idle' && (
                                    <span className="text-slate-400 flex items-center">
                                        <Save className="w-3.5 h-3.5 mr-1" />
                                        Otomatis tersimpan
                                    </span>
                                )}
                            </div>
                        </div>

                        {/* Question Card */}
                        {currentQuestion && (
                            <div className="bg-white rounded-3xl p-7 border border-slate-200 shadow-sm space-y-6">
                                <div className="flex items-center justify-between pb-4 border-b border-slate-100">
                                    <div className="flex items-center gap-3">
                                        <span className="w-10 h-10 rounded-2xl bg-[#FDF2F4] text-[#800020] text-sm font-extrabold flex items-center justify-center">
                                            {currentQuestionIndex + 1}
                                        </span>
                                        <div>
                                            <p className="text-xs font-bold text-slate-700 uppercase tracking-wider">
                                                {currentQuestion.question_type === 'multiple_choice' && 'Pilihan Ganda'}
                                                {currentQuestion.question_type === 'pgk_mcma' && 'PGK MCMA (Kotak Centang)'}
                                                {currentQuestion.question_type === 'pgk_kategori' && (() => {
                                                    const categories = (Array.isArray(currentQuestion.options?.categories) && currentQuestion.options.categories.length >= 2)
                                                        ? currentQuestion.options.categories
                                                        : ['Benar', 'Salah'];
                                                    return `PGK Kategori (${categories[0]} / ${categories[1]})`;
                                                })()}
                                                {currentQuestion.question_type === 'short_answer' && 'Isian Singkat'}
                                                {currentQuestion.question_type === 'essay' && 'Essay / Uraian'}
                                            </p>
                                            <p className="text-[11px] text-slate-400 mt-0.5">
                                                Bobot: {currentQuestion.points} Poin
                                            </p>
                                        </div>
                                    </div>
                                </div>

                                {/* Question Text & Image */}
                                <div>
                                    <QuestionContentRenderer
                                        text={currentQuestion.question_text}
                                        images={currentQuestion.question_images || (currentQuestion.question_image ? [currentQuestion.question_image] : [])}
                                        alignment={currentQuestion.image_alignment || 'center'}
                                        position={currentQuestion.image_position || 'bottom'}
                                        className="text-base text-slate-900 leading-relaxed font-medium"
                                        imageClassName="max-h-80 object-contain"
                                        onImageClick={(src) => setLightboxImage(src)}
                                    />
                                </div>

                                {/* Answer Input Section */}
                                <div className="space-y-3 pt-2">
                                    {currentQuestion.question_type === 'multiple_choice' && (
                                        <div className="space-y-3">
                                            {Object.entries(currentQuestion.options || {}).map(([key, value]) => {
                                                const isSelected = studentAnswers[currentQuestion.id] === key;
                                                const optionImage = currentQuestion.option_images?.[key];
                                                return (
                                                    <label
                                                        key={key}
                                                        className={`flex items-start p-4 rounded-2xl border-2 cursor-pointer transition duration-150 ${
                                                            isSelected
                                                                ? 'border-[#800020] bg-[#FDF2F4] shadow-sm'
                                                                : 'border-slate-200 hover:border-slate-300 bg-white'
                                                        }`}
                                                    >
                                                        <input
                                                            type="radio"
                                                            name={`question-${currentQuestion.id}`}
                                                            value={key}
                                                            checked={isSelected}
                                                            onChange={(e) => handleAnswerChange(currentQuestion.id, e.target.value)}
                                                            className="mt-1 text-[#800020] focus:ring-[#800020] w-4 h-4 shrink-0"
                                                        />
                                                        <div className="ml-3 text-sm font-medium text-slate-900 leading-relaxed flex-1 space-y-2.5">
                                                            <div className="flex items-start">
                                                                <span className="font-extrabold text-[#800020] mr-2 text-base shrink-0">{key}.</span>
                                                                {value ? <span>{value}</span> : null}
                                                            </div>
                                                            {optionImage && (
                                                                <div className="pt-1">
                                                                    <img
                                                                        src={`/storage/${optionImage}`}
                                                                        alt={`Pilihan ${key}`}
                                                                        onClick={(e) => {
                                                                            e.preventDefault();
                                                                            e.stopPropagation();
                                                                            setLightboxImage(`/storage/${optionImage}`);
                                                                        }}
                                                                        className="rounded-xl border border-slate-200 max-h-56 max-w-full object-contain bg-white p-1.5 hover:opacity-95 shadow-sm transition cursor-zoom-in"
                                                                        title="Klik untuk perbesar gambar opsi"
                                                                    />
                                                                </div>
                                                            )}
                                                        </div>
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    )}

                                    {/* PGK MCMA (Kotak Centang) */}
                                    {currentQuestion.question_type === 'pgk_mcma' && (
                                        <div className="space-y-3">
                                            <p className="text-xs font-semibold text-indigo-900 bg-indigo-50 border border-indigo-200 p-3 rounded-xl">
                                                💡 <strong>Petunjuk:</strong> Pilihlah satu atau lebih jawaban yang benar sesuai dengan pertanyaan di atas. (Kotak centang)
                                            </p>

                                            {Object.entries(currentQuestion.options || {}).map(([key, value]) => {
                                                const selectedList = getMcmaSelected(currentQuestion.id);
                                                const isSelected = selectedList.includes(key);
                                                const optionImage = currentQuestion.option_images?.[key];
                                                return (
                                                    <label
                                                        key={key}
                                                        onClick={(e) => {
                                                            e.preventDefault();
                                                            toggleMcmaOption(currentQuestion.id, key);
                                                        }}
                                                        className={`flex items-start p-4 rounded-2xl border-2 cursor-pointer transition duration-150 ${
                                                            isSelected
                                                                ? 'border-indigo-600 bg-indigo-50/70 shadow-sm'
                                                                : 'border-slate-200 hover:border-slate-300 bg-white'
                                                        }`}
                                                    >
                                                        <input
                                                            type="checkbox"
                                                            checked={isSelected}
                                                            onChange={() => {}}
                                                            className="mt-1 text-indigo-600 focus:ring-indigo-500 rounded w-4 h-4 shrink-0"
                                                        />
                                                        <div className="ml-3 text-sm font-medium text-slate-900 leading-relaxed flex-1 space-y-2.5">
                                                            <div className="flex items-start">
                                                                <span className="font-extrabold text-indigo-900 mr-2 text-base shrink-0">{key}.</span>
                                                                {value ? <span>{value}</span> : null}
                                                            </div>
                                                            {optionImage && (
                                                                <div className="pt-1">
                                                                    <img
                                                                        src={`/storage/${optionImage}`}
                                                                        alt={`Pilihan ${key}`}
                                                                        onClick={(e) => {
                                                                            e.preventDefault();
                                                                            e.stopPropagation();
                                                                            setLightboxImage(`/storage/${optionImage}`);
                                                                        }}
                                                                        className="rounded-xl border border-slate-200 max-h-56 max-w-full object-contain bg-white p-1.5 hover:opacity-95 shadow-sm transition cursor-zoom-in"
                                                                        title="Klik untuk perbesar gambar opsi"
                                                                    />
                                                                </div>
                                                            )}
                                                        </div>
                                                    </label>
                                                );
                                            })}
                                        </div>
                                    )}

                                    {/* PGK Kategori */}
                                    {currentQuestion.question_type === 'pgk_kategori' && (() => {
                                        const rows = currentQuestion.options?.rows || [];
                                        const categories = (Array.isArray(currentQuestion.options?.categories) && currentQuestion.options.categories.length >= 2)
                                            ? currentQuestion.options.categories
                                            : ['Benar', 'Salah'];
                                        const cat1 = categories[0] || 'Benar';
                                        const cat2 = categories[1] || 'Salah';
                                        const answersMap = getKategoriMap(currentQuestion.id);

                                        return (
                                            <div className="space-y-4">
                                                <p className="text-xs font-semibold text-teal-900 bg-teal-50 border border-teal-200 p-3 rounded-xl">
                                                    💡 <strong>Petunjuk:</strong> Tentukan <strong>{cat1}</strong> atau <strong>{cat2}</strong> untuk setiap pernyataan pada tabel berikut!
                                                </p>

                                                <div className="overflow-x-auto rounded-2xl border border-slate-200 bg-white shadow-sm">
                                                    <table className="w-full text-sm text-left border-collapse">
                                                        <thead className="bg-slate-50 text-slate-700 font-bold border-b border-slate-200">
                                                            <tr>
                                                                <th className="py-3.5 px-3 w-12 text-center">#</th>
                                                                <th className="py-3.5 px-4 min-w-[240px]">Pernyataan</th>
                                                                <th className="py-3.5 px-3 w-32 text-center text-teal-800 bg-teal-50/60 font-extrabold">{cat1}</th>
                                                                <th className="py-3.5 px-3 w-32 text-center text-slate-700 bg-slate-100/60 font-extrabold">{cat2}</th>
                                                            </tr>
                                                        </thead>
                                                        <tbody className="divide-y divide-slate-100">
                                                            {rows.map((row) => {
                                                                const currentChoice = answersMap[row.id];
                                                                return (
                                                                    <tr key={row.id} className="hover:bg-slate-50/50 transition">
                                                                        <td className="py-4 px-3 text-center font-bold text-slate-900 align-middle">
                                                                            <span className="w-7 h-7 rounded-lg bg-slate-100 inline-flex items-center justify-center text-xs font-extrabold text-slate-800">
                                                                                {row.id}
                                                                            </span>
                                                                        </td>
                                                                        <td className="py-4 px-4 text-slate-800 font-medium leading-relaxed align-middle">
                                                                            <div className="space-y-2">
                                                                                {currentQuestion.option_images?.[row.id] && (
                                                                                    <div className="pt-0.5">
                                                                                        <img
                                                                                            src={`/storage/${currentQuestion.option_images[row.id]}`}
                                                                                            alt={`Pilihan ${row.id}`}
                                                                                            onClick={(e) => {
                                                                                                e.stopPropagation();
                                                                                                setLightboxImage(`/storage/${currentQuestion.option_images[row.id]}`);
                                                                                            }}
                                                                                            className="rounded-xl border border-slate-200 max-h-48 max-w-full object-contain bg-white p-1 hover:opacity-95 shadow-sm transition cursor-zoom-in"
                                                                                            title="Klik untuk perbesar gambar opsi"
                                                                                        />
                                                                                    </div>
                                                                                )}
                                                                                {row.text && <div>{row.text}</div>}
                                                                            </div>
                                                                        </td>
                                                                        <td 
                                                                            onClick={() => setKategoriRowChoice(currentQuestion.id, row.id, cat1)}
                                                                            className={`py-4 px-3 text-center align-middle cursor-pointer transition ${
                                                                                currentChoice === cat1 ? 'bg-teal-50/80 font-bold' : 'hover:bg-slate-50'
                                                                            }`}
                                                                        >
                                                                            <div className="flex items-center justify-center">
                                                                                <input
                                                                                    type="radio"
                                                                                    name={`kategori_${currentQuestion.id}_${row.id}`}
                                                                                    checked={currentChoice === cat1}
                                                                                    onChange={() => setKategoriRowChoice(currentQuestion.id, row.id, cat1)}
                                                                                    className="w-5 h-5 text-teal-600 focus:ring-teal-500 cursor-pointer"
                                                                                />
                                                                            </div>
                                                                        </td>
                                                                        <td 
                                                                            onClick={() => setKategoriRowChoice(currentQuestion.id, row.id, cat2)}
                                                                            className={`py-4 px-3 text-center align-middle cursor-pointer transition ${
                                                                                currentChoice === cat2 ? 'bg-slate-100/80 font-bold' : 'hover:bg-slate-50'
                                                                            }`}
                                                                        >
                                                                            <div className="flex items-center justify-center">
                                                                                <input
                                                                                    type="radio"
                                                                                    name={`kategori_${currentQuestion.id}_${row.id}`}
                                                                                    checked={currentChoice === cat2}
                                                                                    onChange={() => setKategoriRowChoice(currentQuestion.id, row.id, cat2)}
                                                                                    className="w-5 h-5 text-slate-700 focus:ring-slate-500 cursor-pointer"
                                                                                />
                                                                            </div>
                                                                        </td>
                                                                    </tr>
                                                                );
                                                            })}
                                                        </tbody>
                                                    </table>
                                                </div>
                                            </div>
                                        );
                                    })()}

                                    {currentQuestion.question_type === 'short_answer' && (
                                        <div className="space-y-2">
                                            <label className="block text-xs font-bold text-slate-700">
                                                Tuliskan Jawaban Singkat Anda:
                                            </label>
                                            <input
                                                type="text"
                                                value={studentAnswers[currentQuestion.id] || ''}
                                                onChange={(e) => handleAnswerChange(currentQuestion.id, e.target.value)}
                                                onBlur={handleInputBlur}
                                                placeholder="Ketik kata atau angka jawaban..."
                                                className="w-full px-4 py-3 rounded-2xl border-2 border-slate-200 focus:border-[#800020] focus:ring-[#800020]/20 text-sm font-medium"
                                            />
                                            <p className="text-[11px] text-slate-400">
                                                Huruf besar dan kecil tidak memengaruhi kebenaran jawaban.
                                            </p>
                                        </div>
                                    )}

                                    {currentQuestion.question_type === 'essay' && (
                                        <div className="space-y-2">
                                            <label className="block text-xs font-bold text-slate-700">
                                                Tuliskan Jawaban Uraian Anda:
                                            </label>
                                            <textarea
                                                value={studentAnswers[currentQuestion.id] || ''}
                                                onChange={(e) => handleAnswerChange(currentQuestion.id, e.target.value)}
                                                onBlur={handleInputBlur}
                                                placeholder="Tuliskan uraian penjelasan dan langkah penyelesaian Anda secara lengkap..."
                                                rows={7}
                                                className="w-full px-4 py-3 rounded-2xl border-2 border-slate-200 focus:border-[#800020] focus:ring-[#800020]/20 text-sm resize-none leading-relaxed"
                                            />
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}

                        {/* Navigation Buttons */}
                        <div className="flex items-center justify-between gap-4 pt-1">
                            <button
                                type="button"
                                onClick={goPrev}
                                disabled={currentQuestionIndex === 0}
                                className="flex items-center px-5 py-3 rounded-2xl bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-bold text-xs disabled:opacity-40 disabled:cursor-not-allowed transition shadow-sm"
                            >
                                <ChevronLeft className="w-4 h-4 mr-1.5" />
                                Soal Sebelumnya
                            </button>
                            
                            {currentQuestionIndex === questions.length - 1 ? (
                                <button
                                    type="button"
                                    onClick={() => setShowSubmitModal(true)}
                                    className="flex items-center justify-center px-6 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs transition shadow-md"
                                >
                                    <Send className="w-4 h-4 mr-1.5" />
                                    Kumpulkan Ujian Sekarang
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    onClick={goNext}
                                    className="flex items-center px-5 py-3 rounded-2xl bg-[#800020] hover:bg-[#5C0017] text-white font-bold text-xs transition shadow-sm"
                                >
                                    Soal Selanjutnya
                                    <ChevronRight className="w-4 h-4 ml-1.5" />
                                </button>
                            )}
                        </div>
                    </div>

                    {/* Sidebar - Navigator */}
                    <div className="lg:col-span-1 space-y-4">
                        <div className="bg-white rounded-3xl p-5 border border-slate-200 shadow-sm sticky top-6 space-y-4">
                            <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                                <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                                    Lembar Navigasi Soal
                                </h3>
                                <span className="text-[11px] font-bold text-[#800020]">
                                    {answeredCount}/{questions.length}
                                </span>
                            </div>

                            <div className="grid grid-cols-5 gap-2">
                                {questions.map((q, index) => {
                                    const active = currentQuestionIndex === index;
                                    const answered = isAnswered(q.id);
                                    const isPending = dirtyIds.includes(q.id);
                                    const isSynced = syncedIds.includes(q.id);

                                    let btnClass = 'bg-slate-100 text-slate-600 border-slate-200';
                                    if (active) {
                                        btnClass = 'bg-[#800020] text-white border-[#800020] shadow-sm font-extrabold ring-2 ring-[#800020]/30';
                                    } else if (answered && isPending) {
                                        btnClass = 'bg-amber-100 text-amber-800 border-amber-300 font-bold';
                                    } else if (answered && (isSynced || !isPending)) {
                                        btnClass = 'bg-emerald-100 text-emerald-800 border-emerald-300 font-bold';
                                    }

                                    return (
                                        <button
                                            key={q.id}
                                            type="button"
                                            onClick={() => goToQuestion(index)}
                                            className={`aspect-square rounded-xl border flex items-center justify-center text-xs transition hover:scale-105 ${btnClass}`}
                                        >
                                            {index + 1}
                                        </button>
                                    );
                                })}
                            </div>

                            {/* Legend */}
                            <div className="pt-3 border-t border-slate-100 space-y-2 text-[11px] text-slate-600">
                                <div className="flex items-center gap-2">
                                    <span className="w-3.5 h-3.5 rounded bg-[#800020]" />
                                    <span>Sedang dibuka</span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <span className="w-3.5 h-3.5 rounded bg-emerald-100 border border-emerald-300" />
                                    <span>Tersimpan di server</span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <span className="w-3.5 h-3.5 rounded bg-amber-100 border border-amber-300" />
                                    <span>Tersimpan di HP (antre kirim)</span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <span className="w-3.5 h-3.5 rounded bg-slate-100 border border-slate-200" />
                                    <span>Belum dijawab</span>
                                </div>
                            </div>

                            <button
                                type="button"
                                onClick={() => setShowSubmitModal(true)}
                                className="w-full py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700 transition"
                            >
                                Kumpulkan Ujian
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            {/* In-Page Submit Confirmation Modal (No browser confirm) */}
            {showSubmitModal && (
                <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-100 space-y-5 animate-scale-up">
                        <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                            <div className="flex items-center gap-2.5">
                                <div className="w-9 h-9 rounded-xl bg-[#FDF2F4] text-[#800020] flex items-center justify-center font-bold">
                                    <ShieldAlert className="w-5 h-5" />
                                </div>
                                <div>
                                    <h3 className="text-sm font-bold text-slate-900">
                                        Konfirmasi Pengumpulan Ujian
                                    </h3>
                                    <p className="text-[11px] text-slate-500">
                                        {exam.title}
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => setShowSubmitModal(false)}
                                className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center"
                            >
                                <X className="w-4 h-4" />
                            </button>
                        </div>

                        {/* Summary of answers */}
                        <div className="space-y-3">
                            <div className="grid grid-cols-2 gap-3 text-center">
                                <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200">
                                    <p className="text-xs font-bold text-emerald-800">Dijawab</p>
                                    <p className="text-xl font-extrabold text-emerald-600 mt-0.5">{answeredCount}</p>
                                </div>

                                <div className={`p-3.5 rounded-2xl border ${
                                    unansweredCount > 0 
                                        ? 'bg-rose-50 border-rose-200' 
                                        : 'bg-slate-50 border-slate-200'
                                }`}>
                                    <p className={`text-xs font-bold ${unansweredCount > 0 ? 'text-rose-800' : 'text-slate-600'}`}>
                                        Belum Dijawab
                                    </p>
                                    <p className={`text-xl font-extrabold mt-0.5 ${unansweredCount > 0 ? 'text-rose-600' : 'text-slate-400'}`}>
                                        {unansweredCount}
                                    </p>
                                </div>
                            </div>

                            {unansweredCount > 0 && (
                                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-800">
                                    Masih terdapat <strong>{unansweredCount} butir soal</strong> yang belum Anda isi. Soal yang kosong akan dinilai 0 poin.
                                </div>
                            )}

                            {dirtyIds.length > 0 && (
                                <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-xs text-blue-800">
                                    Terdapat <strong>{dirtyIds.length} jawaban</strong> yang baru tersimpan di perangkat dan akan ikut dikirim sekaligus saat Anda menekan tombol kumpulkan.
                                </div>
                            )}

                            <p className="text-xs text-slate-600 font-medium text-center pt-1">
                                Setelah dikumpulkan, lembar jawaban akan ditutup dan tidak dapat diedit kembali.
                            </p>
                        </div>

                        <div className="flex items-center gap-2.5 pt-2 border-t border-slate-100">
                            <button
                                type="button"
                                onClick={() => setShowSubmitModal(false)}
                                disabled={isSubmitting}
                                className="flex-1 py-2.5 rounded-xl border border-slate-200 text-xs font-bold text-slate-700 hover:bg-slate-50 transition"
                            >
                                Periksa Lagi
                            </button>

                            <button
                                type="button"
                                onClick={handleConfirmSubmit}
                                disabled={isSubmitting}
                                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition shadow-sm disabled:opacity-50"
                            >
                                {isSubmitting ? 'Mengumpulkan...' : 'Ya, Kumpulkan'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Offline Finalized Waiting Queue Overlay */}
            {isFinalizedOffline && (
                <div className="fixed inset-0 z-[60] bg-slate-900/75 backdrop-blur-sm flex items-center justify-center p-4">
                    <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4">
                        <div className="flex items-center gap-3 pb-3 border-b border-slate-100">
                            <div className="w-10 h-10 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center shrink-0">
                                {isOnline ? <RefreshCw className="w-5 h-5 animate-spin" /> : <WifiOff className="w-5 h-5" />}
                            </div>
                            <div>
                                <h3 className="text-sm font-bold text-slate-900">
                                    Jawaban Aman di Perangkat • Menunggu Pengiriman
                                </h3>
                                <p className="text-[11px] text-slate-500">
                                    {exam.title}
                                </p>
                            </div>
                        </div>

                        <div className="p-4 rounded-2xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900 space-y-1">
                            <p className="font-bold">Jangan tutup halaman ini sampai pengiriman berhasil.</p>
                            <p>Sebanyak <strong>{answeredCount} dari {questions.length} soal</strong> sudah terkunci aman di perangkat dan otomatis dikirim begitu sinyal internet tersedia.</p>
                        </div>

                        {offlineRetryError && (
                            <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">
                                {offlineRetryError}
                            </p>
                        )}

                        <div className="flex flex-col gap-2 pt-1">
                            <button
                                type="button"
                                onClick={() => submitAllAnswers(offlineAutoSubmitFlag, offlineFinishedAt)}
                                disabled={isSubmitting}
                                className="w-full py-2.5 rounded-xl bg-[#800020] hover:bg-[#5C0017] text-white text-xs font-bold transition flex items-center justify-center gap-2 disabled:opacity-50"
                            >
                                <Send className="w-4 h-4" />
                                {isSubmitting ? 'Mengirim ke Server...' : 'Kirim Sekarang'}
                            </button>

                            <button
                                type="button"
                                onClick={downloadBackupJson}
                                className="w-full py-2.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-bold transition flex items-center justify-center gap-2"
                            >
                                <Download className="w-4 h-4" />
                                Unduh Backup Jawaban (.json)
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Lightbox Preview */}
            {lightboxImage && (
                <div
                    onClick={() => setLightboxImage(null)}
                    className="fixed inset-0 z-[70] bg-black/85 backdrop-blur-sm flex items-center justify-center p-4 cursor-zoom-out"
                >
                    <div className="relative max-w-4xl max-h-[90vh] flex flex-col items-center">
                        <img
                            src={lightboxImage}
                            alt="Ukuran Penuh"
                            className="max-h-[85vh] max-w-full rounded-2xl object-contain shadow-2xl bg-white/10 p-2"
                        />
                        <button
                            type="button"
                            onClick={() => setLightboxImage(null)}
                            className="absolute top-2 right-2 sm:-top-4 sm:-right-4 bg-black/70 hover:bg-black text-white p-2 rounded-full transition shadow-lg"
                        >
                            <X className="w-5 h-5" />
                        </button>
                    </div>
                </div>
            )}
        </AuthenticatedLayout>
    );
}
