<?php

namespace App\Http\Controllers;

use App\Models\Exam;
use App\Models\ExamAccessLog;
use App\Models\ExamQuestion;
use App\Models\Student;
use App\Models\StudentAnswer;
use App\Models\StudentExamAttempt;
use App\Services\ReligionService;
use Carbon\Carbon;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Inertia\Inertia;

class StudentExamController extends Controller
{
    public function index()
    {
        $user = auth()->user();
        $student = Student::with('class')->where('user_id', $user->id)->first();

        if (! $student) {
            return redirect()->route('dashboard');
        }

        $studentGradeLevel = $student->class?->grade_level;

        $exams = Exam::with(['subject', 'teacher.user', 'class', 'classes'])
            ->where(function ($q) use ($student, $studentGradeLevel) {
                $q->where('class_id', $student->class_id)
                    ->orWhereHas('classes', fn ($cq) => $cq->where('classes.id', $student->class_id))
                    ->orWhere(function ($sub) use ($studentGradeLevel) {
                        $sub->whereNull('class_id')
                            ->doesntHave('classes')
                            ->where(function ($cat) use ($studentGradeLevel) {
                                if ($studentGradeLevel == 6) {
                                    $cat->where('exam_category', 'ujian_sekolah')
                                        ->orWhere('exam_category', '!=', 'ujian_sekolah');
                                } else {
                                    $cat->where('exam_category', '!=', 'ujian_sekolah');
                                }
                            });
                    });
            })
            ->where('status', 'published')
            ->orderBy('start_time', 'desc')
            ->get()
            ->filter(function ($exam) use ($student) {
                $subjRel = ReligionService::getSubjectReligion($exam->subject);

                return ReligionService::studentCanAccessSubject($student->religion, $subjRel);
            })
            ->values()
            ->map(function ($exam) use ($student) {
                $attempts = StudentExamAttempt::where('exam_id', $exam->id)
                    ->where('student_id', $student->id)
                    ->orderBy('attempt_number', 'desc')
                    ->get();

                $canAttempt = $attempts->count() < $exam->max_attempts || $exam->max_attempts == 999;
                $isAvailable = $exam->isAvailable();

                $showResult = (bool) ($exam->show_result_immediately ?? true);
                $latestAttempt = $attempts->first();

                if ($latestAttempt && ! $showResult) {
                    $latestAttempt = clone $latestAttempt;
                    $latestAttempt->total_score = null;
                    $latestAttempt->percentage = null;
                }

                $bestScore = $showResult ? $attempts->max('percentage') : null;

                return [
                    'id' => $exam->id,
                    'title' => $exam->title,
                    'description' => $exam->description,
                    'subject' => $exam->subject,
                    'teacher_name' => $exam->teacher?->user?->name ?? 'Guru Pengampu',
                    'duration_minutes' => $exam->duration_minutes,
                    'start_time' => $exam->start_time,
                    'end_time' => $exam->end_time,
                    'max_attempts' => $exam->max_attempts,
                    'exam_category' => $exam->exam_category,
                    'show_result_immediately' => $showResult,
                    'total_questions' => $exam->questions()->count(),
                    'is_available' => $isAvailable,
                    'has_started' => $exam->hasStarted(),
                    'has_ended' => $exam->hasEnded(),
                    'can_attempt' => $canAttempt && $isAvailable,
                    'attempts_count' => $attempts->count(),
                    'latest_attempt' => $latestAttempt,
                    'best_score' => $bestScore,
                ];
            });

        return Inertia::render('Student/Exams/Index', [
            'exams' => $exams,
            'student' => $student,
        ]);
    }

    public function show(Exam $exam)
    {
        $user = auth()->user();
        $student = Student::with('class')->where('user_id', $user->id)->first();

        if (! $student) {
            return redirect()->route('dashboard');
        }

        $assignedClassIds = $exam->assignedClassIds();
        $isClassTargeted = ! empty($assignedClassIds);

        if ($isClassTargeted && ! in_array($student->class_id, $assignedClassIds)) {
            return redirect()->route('student.exams.index')->with('error', 'Ujian ini bukan untuk kelas Anda.');
        }

        if (! $isClassTargeted && $exam->exam_category === 'ujian_sekolah' && $student->class?->grade_level != 6) {
            return redirect()->route('student.exams.index')->with('error', 'Ujian Sekolah ini khusus untuk siswa Kelas 6 (Kelas Akhir).');
        }

        $exam->load(['subject', 'teacher.user', 'class', 'classes']);

        $subjRel = ReligionService::getSubjectReligion($exam->subject);
        if ($subjRel && ! ReligionService::studentCanAccessSubject($student->religion, $subjRel)) {
            return redirect()->route('student.exams.index')->with('error', "Ujian ini khusus untuk siswa beragama {$subjRel}.");
        }

        $attempts = StudentExamAttempt::where('exam_id', $exam->id)
            ->where('student_id', $student->id)
            ->orderBy('attempt_number', 'desc')
            ->get();

        $showResult = (bool) ($exam->show_result_immediately ?? true);
        if (! $showResult) {
            $attempts->transform(function ($att) {
                $att->total_score = null;
                $att->percentage = null;
                return $att;
            });
        }

        $canAttempt = $attempts->count() < $exam->max_attempts || $exam->max_attempts == 999;
        $cachedQuestions = Exam::getCachedQuestions($exam->id);

        return Inertia::render('Student/Exams/Show', [
            'exam' => $exam,
            'attempts' => $attempts,
            'can_attempt' => $canAttempt && $exam->isAvailable(),
            'total_questions' => $cachedQuestions->count(),
            'asset_urls' => $this->extractAssetUrls($cachedQuestions),
        ]);
    }

    public function start(Exam $exam)
    {
        $user = auth()->user();
        $student = Student::with('class')->where('user_id', $user->id)->first();

        if (! $student) {
            return redirect()->route('dashboard');
        }

        $assignedClassIds = $exam->assignedClassIds();
        $isClassTargeted = ! empty($assignedClassIds);

        if ($isClassTargeted && ! in_array($student->class_id, $assignedClassIds)) {
            return redirect()->route('student.exams.index')->with('error', 'Ujian ini bukan untuk kelas Anda.');
        }

        if (! $isClassTargeted && $exam->exam_category === 'ujian_sekolah' && $student->class?->grade_level != 6) {
            return redirect()->route('student.exams.index')->with('error', 'Ujian Sekolah ini khusus untuk siswa Kelas 6 (Kelas Akhir).');
        }

        $subjRel = ReligionService::getSubjectReligion($exam->subject);
        if ($subjRel && ! ReligionService::studentCanAccessSubject($student->religion, $subjRel)) {
            return redirect()->route('student.exams.index')->with('error', "Ujian ini khusus untuk siswa beragama {$subjRel}.");
        }

        if (! $exam->isAvailable()) {
            return back()->with('error', 'Ujian tidak tersedia saat ini.');
        }

        $attemptCount = StudentExamAttempt::where('exam_id', $exam->id)
            ->where('student_id', $student->id)
            ->count();

        if ($attemptCount >= $exam->max_attempts && $exam->max_attempts != 999) {
            return back()->with('error', 'Anda telah mencapai batas maksimal percobaan.');
        }

        $inProgressAttempt = StudentExamAttempt::where('exam_id', $exam->id)
            ->where('student_id', $student->id)
            ->where('status', 'in_progress')
            ->first();

        if ($inProgressAttempt) {
            return redirect()->route('student.exams.take', $inProgressAttempt->id);
        }

        $questionIds = Exam::getCachedQuestions($exam->id)
            ->pluck('id')
            ->all();

        if ($exam->randomize_questions) {
            shuffle($questionIds);
        }

        $attempt = StudentExamAttempt::create([
            'exam_id' => $exam->id,
            'student_id' => $student->id,
            'attempt_number' => $attemptCount + 1,
            'question_order' => $questionIds,
            'started_at' => now(),
            'time_remaining_seconds' => $exam->duration_minutes * 60,
            'status' => 'in_progress',
        ]);

        ExamAccessLog::create([
            'attempt_id' => $attempt->id,
            'event_type' => 'started',
            'ip_address' => request()->ip(),
            'user_agent' => request()->userAgent(),
            'created_at' => now(),
        ]);

        return redirect()->route('student.exams.take', $attempt->id);
    }

    public function takeExam(StudentExamAttempt $attempt)
    {
        $user = auth()->user();
        $student = Student::where('user_id', $user->id)->first();

        if (! $student || $attempt->student_id !== $student->id) {
            abort(403);
        }

        if ($attempt->status !== 'in_progress') {
            return redirect()->route('student.exams.result', $attempt->id);
        }

        if ($attempt->isTimeUp()) {
            return $this->autoSubmit($attempt);
        }

        $exam = $attempt->exam;
        $exam->load(['subject', 'class', 'classes']);

        $cachedQuestions = Exam::getCachedQuestions($exam->id);

        $order = $attempt->question_order;
        if (empty($order)) {
            $questionIds = $cachedQuestions->pluck('id')->all();
            if ($exam->randomize_questions) {
                shuffle($questionIds);
            }
            $attempt->update(['question_order' => $questionIds]);
            $order = $questionIds;
        }

        if (! empty($order)) {
            $questions = $cachedQuestions
                ->whereIn('id', $order)
                ->sortBy(function ($q) use ($order) {
                    $pos = array_search($q->id, $order);

                    return $pos === false ? 999999 : $pos;
                })
                ->values();
        } else {
            $questions = $cachedQuestions->values();
        }

        $assetUrls = $this->extractAssetUrls($questions);
        $questions->each->makeHidden(['correct_answer']);

        $answers = $attempt->answers()
            ->select(['id', 'attempt_id', 'question_id', 'answer_text', 'is_correct', 'points_earned'])
            ->get()
            ->keyBy('question_id');

        return Inertia::render('Student/Exams/Take', [
            'attempt' => $attempt,
            'exam' => $exam,
            'questions' => $questions,
            'answers' => $answers,
            'time_remaining' => $attempt->getRemainingSeconds(),
            'asset_urls' => $assetUrls,
            'offline_grace_minutes' => 120,
        ]);
    }

    public function saveAnswer(Request $request, StudentExamAttempt $attempt)
    {
        $user = auth()->user();
        $student = Student::where('user_id', $user->id)->first();

        if (! $student || $attempt->student_id !== $student->id) {
            return response()->json(['error' => 'Unauthorized'], 403);
        }

        if ($attempt->status !== 'in_progress') {
            return response()->json(['error' => 'Exam already submitted'], 400);
        }

        if ($attempt->isTimeUp() && ! $attempt->isWithinOfflineGracePeriod(120)) {
            $this->autoSubmit($attempt);

            return response()->json(['error' => 'Time is up', 'auto_submitted' => true], 400);
        }

        $validated = $request->validate([
            'question_id' => 'required|exists:exam_questions,id',
            'answer_text' => 'nullable|string',
        ]);

        $this->bulkUpsertAnswers($attempt, [$validated]);

        if (StudentExamAttempt::hasOfflineSyncColumns()) {
            $attempt->update(['last_synced_at' => now()]);
        }

        if ($request->header('X-Inertia')) {
            return back();
        }

        return response()->json(['success' => true, 'answered_count' => $attempt->getAnsweredCount()]);
    }

    public function syncBatch(Request $request, StudentExamAttempt $attempt)
    {
        $user = auth()->user();
        $student = Student::where('user_id', $user->id)->first();

        if (! $student || $attempt->student_id !== $student->id) {
            return response()->json(['error' => 'Unauthorized'], 403);
        }

        if ($attempt->status !== 'in_progress') {
            return response()->json([
                'error' => 'Exam already submitted',
                'already_submitted' => true,
                'redirect_url' => route('student.exams.result', $attempt->id),
            ], 409);
        }

        if ($attempt->isTimeUp() && ! $attempt->isWithinOfflineGracePeriod(120)) {
            $this->autoSubmit($attempt);

            return response()->json(['error' => 'Time is up', 'auto_submitted' => true], 400);
        }

        $validated = $request->validate([
            'answers' => 'required|array|min:1',
            'answers.*.question_id' => 'required|integer',
            'answers.*.answer_text' => 'nullable|string',
        ]);

        $syncedIds = DB::transaction(function () use ($attempt, $validated) {
            return $this->bulkUpsertAnswers($attempt, $validated['answers']);
        });

        if (StudentExamAttempt::hasOfflineSyncColumns()) {
            $attempt->update(['last_synced_at' => now()]);
        } else {
            $attempt->touch();
        }

        return response()->json([
            'success' => true,
            'synced_question_ids' => $syncedIds,
            'answered_count' => $attempt->getAnsweredCount(),
        ]);
    }

    public function submit(Request $request, StudentExamAttempt $attempt)
    {
        $user = auth()->user();
        $student = Student::where('user_id', $user->id)->first();

        if (! $student || $attempt->student_id !== $student->id) {
            if ($request->expectsJson()) {
                return response()->json(['error' => 'Unauthorized'], 403);
            }
            abort(403);
        }

        if ($attempt->status !== 'in_progress') {
            $redirectUrl = route('student.exams.result', $attempt->id);
            if ($request->expectsJson()) {
                return response()->json([
                    'success' => true,
                    'already_submitted' => true,
                    'redirect_url' => $redirectUrl,
                ]);
            }

            return redirect($redirectUrl);
        }

        $validated = $request->validate([
            'answers' => 'nullable|array',
            'answers.*.question_id' => 'required_with:answers|integer',
            'answers.*.answer_text' => 'nullable|string',
            'client_finished_at' => 'nullable|string',
            'is_offline_submission' => 'nullable|boolean',
            'is_auto_submit' => 'nullable|boolean',
        ]);

        if ($attempt->isTimeUp() && ! $attempt->isWithinOfflineGracePeriod(120)) {
            $this->autoSubmit($attempt, $validated['answers'] ?? []);
            $redirectUrl = route('student.exams.result', $attempt->id);
            if ($request->expectsJson()) {
                return response()->json([
                    'success' => true,
                    'auto_submitted' => true,
                    'redirect_url' => $redirectUrl,
                ]);
            }

            return redirect($redirectUrl)
                ->with('info', 'Waktu ujian telah habis. Jawaban Anda berhasil dikumpulkan secara otomatis.');
        }

        DB::transaction(function () use ($attempt, $validated) {
            if (! empty($validated['answers'])) {
                $this->bulkUpsertAnswers($attempt, $validated['answers']);
            }

            $updateData = [
                'submitted_at' => now(),
                'auto_submitted' => (bool) ($validated['is_auto_submit'] ?? false),
                'status' => 'submitted',
            ];

            if (StudentExamAttempt::hasOfflineSyncColumns()) {
                $updateData['last_synced_at'] = now();
                $updateData['is_offline_submission'] = (bool) ($validated['is_offline_submission'] ?? false);
                if (! empty($validated['client_finished_at'])) {
                    try {
                        $updateData['client_finished_at'] = Carbon::parse($validated['client_finished_at']);
                    } catch (\Throwable) {
                        $updateData['client_finished_at'] = now();
                    }
                }
            }

            $attempt->update($updateData);
            $attempt->calculateScore();

            $hasEssay = $attempt->answers()
                ->whereHas('question', fn ($q) => $q->where('question_type', 'essay'))
                ->exists();

            if (! $hasEssay) {
                $attempt->update(['status' => 'graded']);
                $this->syncToRapor($attempt);
            }

            ExamAccessLog::create([
                'attempt_id' => $attempt->id,
                'event_type' => ($validated['is_auto_submit'] ?? false) ? 'timeout' : 'submitted',
                'ip_address' => request()->ip(),
                'created_at' => now(),
            ]);
        });

        $redirectUrl = route('student.exams.result', $attempt->id);

        if ($request->expectsJson()) {
            return response()->json([
                'success' => true,
                'redirect_url' => $redirectUrl,
            ]);
        }

        return redirect($redirectUrl)
            ->with('success', 'Ujian berhasil dikumpulkan.');
    }

    private function autoSubmit(StudentExamAttempt $attempt, array $answersPayload = [])
    {
        if ($attempt->status !== 'in_progress') {
            return redirect()->route('student.exams.result', $attempt->id);
        }

        DB::transaction(function () use ($attempt, $answersPayload) {
            if (! empty($answersPayload)) {
                $this->bulkUpsertAnswers($attempt, $answersPayload);
            }

            $attempt->update([
                'submitted_at' => now(),
                'auto_submitted' => true,
                'status' => 'submitted',
            ]);

            $attempt->calculateScore();

            $hasEssay = $attempt->answers()
                ->whereHas('question', fn ($q) => $q->where('question_type', 'essay'))
                ->exists();

            if (! $hasEssay) {
                $attempt->update(['status' => 'graded']);
                $this->syncToRapor($attempt);
            }

            ExamAccessLog::create([
                'attempt_id' => $attempt->id,
                'event_type' => 'timeout',
                'created_at' => now(),
            ]);
        });

        return redirect()->route('student.exams.result', $attempt->id)
            ->with('info', 'Waktu ujian telah habis. Jawaban Anda berhasil dikumpulkan secara otomatis.');
    }

    /**
     * Bulk upsert jawaban siswa dalam 1 query tanpa menulis spam log auto_save.
     *
     * @param  array<int, array{question_id: int|string, answer_text?: string|null}>  $answersPayload
     * @return array<int, int>
     */
    protected function bulkUpsertAnswers(StudentExamAttempt $attempt, array $answersPayload): array
    {
        $questionsById = Exam::getCachedQuestions((int) $attempt->exam_id)->keyBy('id');
        $now = now();
        $rows = [];
        $syncedIds = [];

        foreach ($answersPayload as $item) {
            $qId = (int) ($item['question_id'] ?? 0);
            $question = $questionsById->get($qId);
            if (! $question) {
                continue;
            }

            $answerText = isset($item['answer_text']) ? (string) $item['answer_text'] : null;
            if ($answerText === '') {
                $answerText = null;
            }

            if ($question->question_type === 'essay') {
                $isCorrect = null;
                $pointsEarned = 0;
            } else {
                $isCorrect = $answerText !== null ? $question->checkAnswer($answerText) : false;
                $pointsEarned = $answerText !== null ? $question->getPointsForAnswer($answerText) : 0;
            }

            $rows[] = [
                'attempt_id' => $attempt->id,
                'question_id' => $qId,
                'answer_text' => $answerText,
                'is_correct' => $isCorrect,
                'points_earned' => $pointsEarned,
                'created_at' => $now,
                'updated_at' => $now,
            ];
            $syncedIds[] = $qId;
        }

        if (! empty($rows)) {
            StudentAnswer::upsert(
                $rows,
                ['attempt_id', 'question_id'],
                ['answer_text', 'is_correct', 'points_earned', 'updated_at']
            );
        }

        return $syncedIds;
    }

    /**
     * Kumpulkan URL gambar soal dan opsi untuk pre-cache offline Service Worker.
     *
     * @return array<int, string>
     */
    protected function extractAssetUrls($questions): array
    {
        $urls = [];
        foreach ($questions as $q) {
            foreach ($q->getAllImages() as $path) {
                if ($path) {
                    $urls[] = '/storage/'.ltrim($path, '/');
                }
            }
            if (! empty($q->option_images) && is_array($q->option_images)) {
                foreach ($q->option_images as $path) {
                    if ($path) {
                        $urls[] = '/storage/'.ltrim($path, '/');
                    }
                }
            }
        }

        return array_values(array_unique($urls));
    }

    public function result(StudentExamAttempt $attempt)
    {
        $user = auth()->user();
        $student = Student::where('user_id', $user->id)->first();

        if (! $student || $attempt->student_id !== $student->id) {
            abort(403);
        }

        $attempt->load(['exam.subject', 'answers.question']);

        $showResult = (bool) ($attempt->exam->show_result_immediately ?? true);

        if (! $showResult) {
            $maskedAttempt = clone $attempt;
            $maskedAttempt->total_score = null;
            $maskedAttempt->percentage = null;

            return Inertia::render('Student/Exams/Result', [
                'attempt' => $maskedAttempt,
                'statistics' => null,
                'show_result_immediately' => false,
            ]);
        }

        $totalExamPoints = (float) $attempt->exam->totalPoints();
        if ($totalExamPoints <= 0 && $attempt->exam->total_points > 0) {
            $totalExamPoints = (float) $attempt->exam->total_points;
        }

        $earnedPoints = (float) $attempt->answers->sum('points_earned');
        $calcPercentage = $totalExamPoints > 0 ? round(($earnedPoints / $totalExamPoints) * 100, 1) : (float) $attempt->percentage;
        $attempt->total_score = $earnedPoints;
        $attempt->percentage = $calcPercentage;

        $totalQuestions = $attempt->exam->questions()->count();
        $answeredCount = $attempt->getAnsweredCount();

        $mcCount = $attempt->exam->questions()->where('question_type', 'multiple_choice')->count();
        $mcCorrect = $attempt->answers()
            ->whereHas('question', fn ($q) => $q->where('question_type', 'multiple_choice'))
            ->where('is_correct', true)
            ->count();

        $pgkMcmaCount = $attempt->exam->questions()->where('question_type', 'pgk_mcma')->count();
        $pgkMcmaCorrect = $attempt->answers()
            ->whereHas('question', fn ($q) => $q->where('question_type', 'pgk_mcma'))
            ->where('is_correct', true)
            ->count();

        $pgkKategoriCount = $attempt->exam->questions()->where('question_type', 'pgk_kategori')->count();
        $pgkKategoriCorrect = $attempt->answers()
            ->whereHas('question', fn ($q) => $q->where('question_type', 'pgk_kategori'))
            ->where('is_correct', true)
            ->count();

        $shortCount = $attempt->exam->questions()->where('question_type', 'short_answer')->count();
        $shortCorrect = $attempt->answers()
            ->whereHas('question', fn ($q) => $q->where('question_type', 'short_answer'))
            ->where('is_correct', true)
            ->count();

        $essayCount = $attempt->exam->questions()->where('question_type', 'essay')->count();
        $essayGraded = $attempt->answers()
            ->whereHas('question', fn ($q) => $q->where('question_type', 'essay'))
            ->whereNotNull('is_correct')
            ->count();

        $statistics = [
            'total_questions' => $totalQuestions,
            'answered' => $answeredCount,
            'mc_correct' => $mcCorrect.'/'.$mcCount,
            'pgk_mcma_correct' => $pgkMcmaCorrect.'/'.$pgkMcmaCount,
            'pgk_kategori_correct' => $pgkKategoriCorrect.'/'.$pgkKategoriCount,
            'short_correct' => $shortCorrect.'/'.$shortCount,
            'essay_graded' => $essayGraded.'/'.$essayCount,
            'is_passed' => $attempt->isPassed(),
        ];

        return Inertia::render('Student/Exams/Result', [
            'attempt' => $attempt,
            'statistics' => $statistics,
            'show_result_immediately' => true,
        ]);
    }

    public function review(StudentExamAttempt $attempt)
    {
        $user = auth()->user();
        $student = Student::where('user_id', $user->id)->first();

        if (! $student || $attempt->student_id !== $student->id) {
            abort(403);
        }

        if (! $attempt->exam->show_review) {
            return back()->with('error', 'Review jawaban tidak diizinkan untuk ujian ini.');
        }

        $attempt->load(['exam.subject', 'answers.question']);

        $order = $attempt->question_order ?? [];
        if (! empty($order)) {
            $questions = $attempt->exam->questions()
                ->whereIn('id', $order)
                ->get()
                ->sortBy(function ($q) use ($order) {
                    $pos = array_search($q->id, $order);
                    return $pos === false ? 999999 : $pos;
                })
                ->values();
        } else {
            $questions = $attempt->exam->questions()->orderBy('order_number')->get();
        }

        return Inertia::render('Student/Exams/Review', [
            'attempt' => $attempt,
            'questions' => $questions,
            'answers' => $attempt->answers->keyBy('question_id'),
        ]);
    }

    private function syncToRapor(StudentExamAttempt $attempt)
    {
        $exam = $attempt->exam;
        $studentClassId = $attempt->student?->class_id ?? $exam->class_id;

        $teacherSubject = DB::table('teacher_subjects')
            ->where('subject_id', $exam->subject_id)
            ->where('academic_year_id', $exam->academic_year_id)
            ->when($studentClassId, fn ($q) => $q->where('class_id', $studentClassId))
            ->first();

        if ($teacherSubject) {
            $existingGrade = DB::table('student_grades')
                ->where('student_id', $attempt->student_id)
                ->where('teacher_subject_id', $teacherSubject->id)
                ->where('academic_year_id', $exam->academic_year_id)
                ->first();

            $tugas = $existingGrade->tugas_avg ?? 0.00;
            $uts = $existingGrade->uts_score ?? 0.00;
            $uas = $existingGrade->uas_score ?? 0.00;

            $category = $exam->exam_category;
            if ($category === 'uts') {
                $uts = $attempt->percentage;
            } elseif ($category === 'uas') {
                $uas = $attempt->percentage;
            } else {
                $tugas = $attempt->percentage;
            }

            $finalScore = round(($tugas * 0.30) + ($uts * 0.30) + ($uas * 0.40), 2);

            $letterGrade = 'C';
            if ($finalScore >= 89.00) {
                $letterGrade = 'A';
            } elseif ($finalScore >= 78.00) {
                $letterGrade = 'B';
            } elseif ($finalScore >= 65.00) {
                $letterGrade = 'C';
            } else {
                $letterGrade = 'D';
            }

            DB::table('student_grades')->updateOrInsert(
                [
                    'student_id' => $attempt->student_id,
                    'teacher_subject_id' => $teacherSubject->id,
                    'academic_year_id' => $exam->academic_year_id,
                ],
                [
                    'grade_type' => $category,
                    'tugas_avg' => $tugas,
                    'uts_score' => $uts,
                    'uas_score' => $uas,
                    'final_score' => $finalScore,
                    'letter_grade' => $letterGrade,
                    'exam_id' => $exam->id,
                    'updated_at' => now(),
                ]
            );
        }
    }
}
