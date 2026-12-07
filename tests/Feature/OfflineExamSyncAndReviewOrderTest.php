<?php

namespace Tests\Feature;

use App\Models\Classes;
use App\Models\Exam;
use App\Models\ExamQuestion;
use App\Models\Student;
use App\Models\StudentExamAttempt;
use App\Models\Subject;
use App\Models\Teacher;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

class OfflineExamSyncAndReviewOrderTest extends TestCase
{
    use RefreshDatabase;

    protected User $teacherUser;
    protected Teacher $teacher;
    protected User $studentUser;
    protected Student $student;
    protected Classes $schoolClass;
    protected Subject $subject;

    protected function setUp(): void
    {
        parent::setUp();

        DB::table('academic_years')->insert([
            'id' => 1,
            'name' => '2026/2027',
            'semester' => 'ganjil',
            'is_active' => true,
            'start_date' => '2026-07-01',
            'end_date' => '2026-12-31',
            'created_at' => now(),
            'updated_at' => now(),
        ]);

        $this->schoolClass = Classes::create([
            'academic_year_id' => 1,
            'name' => 'Kelas 5A',
            'grade_level' => 5,
        ]);

        $this->subject = Subject::create([
            'name' => 'IPAS',
            'code' => 'IPAS',
        ]);

        $this->teacherUser = User::factory()->create(['role' => 'guru']);
        $this->teacher = Teacher::create([
            'user_id' => $this->teacherUser->id,
            'nip' => '198001012010011002',
            'full_name' => 'Guru Uji',
        ]);

        $this->studentUser = User::factory()->create(['role' => 'siswa']);
        $this->student = Student::create([
            'user_id' => $this->studentUser->id,
            'class_id' => $this->schoolClass->id,
            'nis' => '1001',
            'nisn' => '1001',
            'full_name' => 'Siswa Uji',
            'gender' => 'P',
            'birth_place' => 'Tana Toraja',
            'birth_date' => '2015-01-01',
            'entry_date' => '2026-07-01',
        ]);
    }

    public function test_take_exam_hides_correct_answer_and_sync_batch_upserts_answers(): void
    {
        $exam = Exam::create([
            'teacher_id' => $this->teacher->id,
            'subject_id' => $this->subject->id,
            'class_id' => $this->schoolClass->id,
            'academic_year_id' => 1,
            'title' => 'Ujian Offline First',
            'duration_minutes' => 60,
            'start_time' => now()->subMinutes(10),
            'end_time' => now()->addMinutes(60),
            'exam_category' => 'ulangan_harian',
            'status' => 'published',
        ]);

        $q1 = ExamQuestion::create([
            'exam_id' => $exam->id,
            'question_type' => 'multiple_choice',
            'question_text' => 'Soal 1',
            'options' => ['A' => '1', 'B' => '2', 'C' => '3', 'D' => '4'],
            'correct_answer' => 'B',
            'points' => 10,
            'order_number' => 1,
        ]);

        $q2 = ExamQuestion::create([
            'exam_id' => $exam->id,
            'question_type' => 'short_answer',
            'question_text' => 'Soal 2',
            'correct_answer' => 'Jakarta',
            'points' => 10,
            'order_number' => 2,
        ]);

        $attempt = StudentExamAttempt::create([
            'exam_id' => $exam->id,
            'student_id' => $this->student->id,
            'attempt_number' => 1,
            'question_order' => [$q2->id, $q1->id],
            'started_at' => now(),
            'status' => 'in_progress',
        ]);

        // Ensure correct_answer is hidden in Inertia payload
        $this->actingAs($this->studentUser)
            ->get(route('student.exams.take', $attempt->id))
            ->assertOk()
            ->assertInertia(fn (Assert $page) => $page
                ->component('Student/Exams/Take')
                ->has('questions', 2)
                ->missing('questions.0.correct_answer')
                ->missing('questions.1.correct_answer')
            );

        // Batch sync both questions in 1 request
        $this->actingAs($this->studentUser)
            ->postJson(route('student.exams.sync-batch', $attempt->id), [
                'answers' => [
                    ['question_id' => $q1->id, 'answer_text' => 'B'],
                    ['question_id' => $q2->id, 'answer_text' => 'Bandung'],
                ],
            ])
            ->assertOk()
            ->assertJson(['success' => true, 'answered_count' => 2]);

        // Final submit overrides q2 with unsynced local answer and scores immediately
        $this->actingAs($this->studentUser)
            ->postJson(route('student.exams.submit', $attempt->id), [
                'answers' => [
                    ['question_id' => $q1->id, 'answer_text' => 'B'],
                    ['question_id' => $q2->id, 'answer_text' => 'Jakarta'],
                ],
                'is_offline_submission' => true,
            ])
            ->assertOk()
            ->assertJson(['success' => true]);

        $attempt->refresh();
        $this->assertSame('graded', $attempt->status);
        $this->assertEquals(20.0, (float) $attempt->total_score);
        $this->assertEquals(100.0, (float) $attempt->percentage);
    }

    public function test_teacher_review_displays_questions_in_teacher_order_not_student_random_order(): void
    {
        $exam = Exam::create([
            'teacher_id' => $this->teacher->id,
            'subject_id' => $this->subject->id,
            'class_id' => $this->schoolClass->id,
            'academic_year_id' => 1,
            'title' => 'Ujian Acak',
            'duration_minutes' => 60,
            'start_time' => now()->subMinutes(10),
            'end_time' => now()->addMinutes(60),
            'randomize_questions' => true,
            'exam_category' => 'ulangan_harian',
            'status' => 'published',
        ]);

        $q1 = ExamQuestion::create([
            'exam_id' => $exam->id,
            'question_type' => 'multiple_choice',
            'question_text' => 'Soal Urut 1',
            'options' => ['A' => '1', 'B' => '2', 'C' => '3', 'D' => '4'],
            'correct_answer' => 'A',
            'points' => 10,
            'order_number' => 1,
        ]);

        $q2 = ExamQuestion::create([
            'exam_id' => $exam->id,
            'question_type' => 'multiple_choice',
            'question_text' => 'Soal Urut 2',
            'options' => ['A' => '1', 'B' => '2', 'C' => '3', 'D' => '4'],
            'correct_answer' => 'B',
            'points' => 10,
            'order_number' => 2,
        ]);

        $attempt = StudentExamAttempt::create([
            'exam_id' => $exam->id,
            'student_id' => $this->student->id,
            'attempt_number' => 1,
            // Student saw reversed order [q2, q1]
            'question_order' => [$q2->id, $q1->id],
            'started_at' => now()->subMinutes(5),
            'submitted_at' => now(),
            'status' => 'graded',
        ]);

        $this->actingAs($this->teacherUser)
            ->get(route('exams.attempts.review', ['exam' => $exam->id, 'attempt' => $attempt->id]))
            ->assertOk()
            ->assertInertia(fn (Assert $page) => $page
                ->component('Exams/Review')
                ->where('questions.0.id', $q1->id)
                ->where('questions.1.id', $q2->id)
            );
    }
}
