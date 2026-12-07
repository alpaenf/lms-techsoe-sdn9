<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Collection;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\BelongsToMany;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Support\Facades\Cache;

class Exam extends Model
{
    protected $fillable = [
        'teacher_id',
        'subject_id',
        'class_id',
        'academic_year_id',
        'title',
        'description',
        'duration_minutes',
        'start_time',
        'end_time',
        'max_attempts',
        'randomize_questions',
        'show_review',
        'show_result_immediately',
        'passing_score',
        'exam_category',
        'status',
    ];

    protected $casts = [
        'start_time' => 'datetime:Y-m-d\TH:i',
        'end_time' => 'datetime:Y-m-d\TH:i',
        'randomize_questions' => 'boolean',
        'show_review' => 'boolean',
        'show_result_immediately' => 'boolean',
        'passing_score' => 'decimal:2',
    ];

    protected $appends = ['total_points', 'target_class_label'];

    public function getTotalPointsAttribute(): int
    {
        return $this->totalPoints();
    }

    public function getTargetClassLabelAttribute(): string
    {
        $classes = $this->relationLoaded('classes') ? $this->classes : $this->classes()->get();

        if ($classes->count() > 1) {
            return $classes->pluck('name')->join(', ');
        }

        if ($classes->count() === 1) {
            return $classes->first()->name;
        }

        $singleClass = $this->relationLoaded('class') ? $this->getRelation('class') : $this->class;
        if ($singleClass) {
            return $singleClass->name;
        }

        if ($this->exam_category === 'ujian_sekolah') {
            return 'Seluruh Kelas 6 (Kelas Akhir)';
        }

        return 'Semua Rombel';
    }

    public function classes(): BelongsToMany
    {
        return $this->belongsToMany(Classes::class, 'exam_classes', 'exam_id', 'class_id')->withTimestamps();
    }

    public function assignedClassIds(): array
    {
        $ids = $this->classes()->pluck('classes.id')->toArray();
        if ($this->class_id && ! in_array($this->class_id, $ids)) {
            $ids[] = $this->class_id;
        }

        return $ids;
    }

    public function teacher(): BelongsTo
    {
        return $this->belongsTo(Teacher::class);
    }

    public function subject(): BelongsTo
    {
        return $this->belongsTo(Subject::class);
    }

    public function class(): BelongsTo
    {
        return $this->belongsTo(Classes::class, 'class_id');
    }

    public function academicYear(): BelongsTo
    {
        return $this->belongsTo(AcademicYear::class);
    }

    public function questions(): HasMany
    {
        return $this->hasMany(ExamQuestion::class)->orderBy('order_number');
    }

    public function attempts(): HasMany
    {
        return $this->hasMany(StudentExamAttempt::class);
    }

    public function scopePublished($query)
    {
        return $query->where('status', 'published');
    }

    public function scopeAvailable($query)
    {
        return $query->published()
            ->where('start_time', '<=', now())
            ->where('end_time', '>=', now());
    }

    public function isAvailable(): bool
    {
        return $this->status === 'published'
            && now()->between($this->start_time, $this->end_time);
    }

    public function totalPoints(): int
    {
        if (array_key_exists('questions_sum_points', $this->attributes)) {
            return (int) $this->attributes['questions_sum_points'];
        }

        if ($this->relationLoaded('questions')) {
            return (int) $this->questions->sum('points');
        }

        return (int) $this->questions()->sum('points');
    }

    /**
     * Ambil daftar soal ujian terurut dari cache untuk mengurangi query saat ujian serentak.
     */
    public static function getCachedQuestions(int $examId): Collection
    {
        $rows = Cache::remember("exam_questions_v2_{$examId}", 3600, function () use ($examId) {
            return ExamQuestion::where('exam_id', $examId)
                ->orderBy('order_number')
                ->orderBy('id')
                ->get()
                ->map(fn (ExamQuestion $q) => $q->getAttributes())
                ->all();
        });

        return ExamQuestion::hydrate($rows);
    }

    public static function clearQuestionsCache(int $examId): void
    {
        Cache::forget("exam_questions_v2_{$examId}");
    }

    public function hasStarted(): bool
    {
        return now()->greaterThanOrEqualTo($this->start_time);
    }

    public function hasEnded(): bool
    {
        return now()->greaterThan($this->end_time);
    }
}
