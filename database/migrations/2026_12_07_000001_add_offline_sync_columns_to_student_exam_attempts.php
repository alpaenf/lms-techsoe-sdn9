<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('student_exam_attempts', function (Blueprint $table) {
            if (! Schema::hasColumn('student_exam_attempts', 'last_synced_at')) {
                $table->timestamp('last_synced_at')->nullable()->after('status');
            }
            if (! Schema::hasColumn('student_exam_attempts', 'client_finished_at')) {
                $table->timestamp('client_finished_at')->nullable()->after('last_synced_at');
            }
            if (! Schema::hasColumn('student_exam_attempts', 'is_offline_submission')) {
                $table->boolean('is_offline_submission')->default(false)->after('client_finished_at');
            }
        });
    }

    public function down(): void
    {
        Schema::table('student_exam_attempts', function (Blueprint $table) {
            $columns = array_filter(
                ['last_synced_at', 'client_finished_at', 'is_offline_submission'],
                fn (string $col) => Schema::hasColumn('student_exam_attempts', $col)
            );

            if (! empty($columns)) {
                $table->dropColumn($columns);
            }
        });
    }
};
