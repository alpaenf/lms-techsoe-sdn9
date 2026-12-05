<?php

namespace Tests\Feature;

use App\Models\AcademicGradebook;
use App\Models\Classes;
use App\Models\Exam;
use App\Models\ExamQuestion;
use App\Models\Student;
use App\Models\Subject;
use App\Models\Teacher;
use App\Models\User;
use App\Services\ExamWordExportService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\DB;
use Tests\TestCase;

class PenilaianAndWordExportFixTest extends TestCase
{
    use RefreshDatabase;

    protected User $teacherUser;
    protected Teacher $teacher;
    protected Classes $schoolClass;
    protected Subject $subject;
    protected Student $student;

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
            'name' => 'KELAS III',
            'grade_level' => 3,
        ]);

        $this->subject = Subject::create([
            'name' => 'Bahasa Inggris',
            'code' => 'BING-SD',
        ]);

        $this->teacherUser = User::factory()->create([
            'role' => 'guru',
        ]);

        $this->teacher = Teacher::create([
            'user_id' => $this->teacherUser->id,
            'nip' => '198001012010011001',
            'full_name' => 'YUNIKE BULI, S.Pd., M.Pd.',
        ]);

        $studentUser = User::factory()->create([
            'role' => 'siswa',
        ]);

        $this->student = Student::create([
            'user_id' => $studentUser->id,
            'class_id' => $this->schoolClass->id,
            'nis' => '3175891316',
            'nisn' => '3175891316',
            'full_name' => 'Siswa Uji',
            'gender' => 'L',
        ]);
    }

    public function test_penilaian_save_stores_sumatif_and_sas_and_syncs_student_grades_with_grade_type(): void
    {
        $gradebook = AcademicGradebook::create([
            'academic_year_id' => 1,
            'class_id' => $this->schoolClass->id,
            'subject_id' => $this->subject->id,
            'teacher_id' => $this->teacher->id,
            'semester' => 1,
            'material_scopes' => [],
        ]);

        $response = $this->actingAs($this->teacherUser)->post('/penilaian/save', [
            'gradebook_id' => $gradebook->id,
            'scores' => [
                [
                    'student_id' => $this->student->id,
                    'formatif_scores' => [
                        'lm1' => ['tp1' => 61, 'tp2' => 62],
                    ],
                    'sumatif_lm_scores' => [
                        'lm1' => 90,
                    ],
                    'sas_score' => 97,
                    'final_score' => 92.8,
                    'notes' => 'Sangat baik dalam memahami materi.',
                ],
            ],
        ]);

        $response->assertRedirect();
        $response->assertSessionHas('message');

        $this->assertDatabaseHas('academic_gradebook_scores', [
            'gradebook_id' => $gradebook->id,
            'student_id' => $this->student->id,
            'sas_score' => 97,
            'final_score' => 92.8,
        ]);

        $this->assertDatabaseHas('student_grades', [
            'student_id' => $this->student->id,
            'academic_year_id' => 1,
            'grade_type' => 'uas',
            'uts_score' => 90,
            'uas_score' => 97,
            'final_score' => 92.8,
            'letter_grade' => 'A',
        ]);
    }

    public function test_exam_word_export_produces_valid_docx_with_well_formed_xml(): void
    {
        $exam = Exam::create([
            'teacher_id' => $this->teacher->id,
            'subject_id' => $this->subject->id,
            'class_id' => $this->schoolClass->id,
            'academic_year_id' => 1,
            'title' => 'Asesmen Sumatif Akhir Semester & Uji <XML>',
            'duration_minutes' => 90,
            'start_time' => now(),
            'end_time' => now()->addHours(2),
            'exam_category' => 'uas',
            'status' => 'published',
        ]);

        ExamQuestion::create([
            'exam_id' => $exam->id,
            'question_type' => 'multiple_choice',
            'question_text' => "What is 2 & 3?\x07",
            'options' => ['A' => 'One', 'B' => 'Two < Three', 'C' => 'Four', 'D' => 'Five'],
            'correct_answer' => 'B',
            'points' => 10,
            'order_number' => 1,
        ]);

        ExamQuestion::create([
            'exam_id' => $exam->id,
            'question_type' => 'pgk_kategori',
            'question_text' => 'Pilih pernyataan yang benar:',
            'options' => [
                'categories' => ['Benar', 'Salah'],
                'rows' => [
                    ['id' => '1', 'text' => 'Matahari terbit di timur'],
                ],
            ],
            'correct_answer' => ['1' => 'Benar'],
            'points' => 10,
            'order_number' => 2,
        ]);

        $service = app(ExamWordExportService::class);
        $docxPath = $service->generate($exam);

        $this->assertFileExists($docxPath);

        $zip = new \ZipArchive();
        $this->assertTrue($zip->open($docxPath) === true, 'Generated .docx must be a valid ZIP archive.');

        $requiredEntries = [
            '_rels/.rels',
            '[Content_Types].xml',
            'word/document.xml',
            'word/styles.xml',
            'word/_rels/document.xml.rels',
        ];

        foreach ($requiredEntries as $entry) {
            $this->assertNotFalse($zip->locateName($entry), "Missing required OOXML entry: {$entry}");
        }

        libxml_use_internal_errors(true);
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $name = $zip->getNameIndex($i);
            if (str_ends_with($name, '.xml') || str_ends_with($name, '.rels')) {
                $content = $zip->getFromIndex($i);
                $dom = new \DOMDocument();
                $loaded = $dom->loadXML($content);
                $errors = libxml_get_errors();
                libxml_clear_errors();
                $this->assertTrue($loaded, "XML entry '{$name}' failed to parse: " . json_encode($errors));
            }
        }

        $documentXml = $zip->getFromName('word/document.xml');
        $this->assertStringContainsString('ASESMEN SUMATIF AKHIR SEMESTER &amp; UJI &lt;XML&gt;', $documentXml);
        $this->assertStringContainsString('What is 2 &amp; 3?', $documentXml);

        $zip->close();
        @unlink($docxPath);
    }
}
