# Zig's own linker doesn't make the names __start_SECTION and __stop_SECTION: this is linked
# after all that has something in these sections, those of the base and raisin's own
# programs (../own.zig).
.section raisin_vars_base,"aw",@progbits
.globl __stop_raisin_vars_base
__stop_raisin_vars_base:
.section raisin_marks_base,"a",@progbits
.globl __stop_raisin_marks_base
__stop_raisin_marks_base:
.section raisin_vars_journal,"aw",@progbits
.globl __stop_raisin_vars_journal
__stop_raisin_vars_journal:
.section raisin_marks_journal,"a",@progbits
.globl __stop_raisin_marks_journal
__stop_raisin_marks_journal:
.section raisin_vars_parts,"aw",@progbits
.globl __stop_raisin_vars_parts
__stop_raisin_vars_parts:
.section raisin_marks_parts,"a",@progbits
.globl __stop_raisin_marks_parts
__stop_raisin_marks_parts:
.section raisin_vars_releases,"aw",@progbits
.globl __stop_raisin_vars_releases
__stop_raisin_vars_releases:
.section raisin_marks_releases,"a",@progbits
.globl __stop_raisin_marks_releases
__stop_raisin_marks_releases:
.section raisin_vars_release,"aw",@progbits
.globl __stop_raisin_vars_release
__stop_raisin_vars_release:
.section raisin_marks_release,"a",@progbits
.globl __stop_raisin_marks_release
__stop_raisin_marks_release:
.section raisin_vars_serve,"aw",@progbits
.globl __stop_raisin_vars_serve
__stop_raisin_vars_serve:
.section raisin_marks_serve,"a",@progbits
.globl __stop_raisin_marks_serve
__stop_raisin_marks_serve:
.section raisin_vars_cluster,"aw",@progbits
.globl __stop_raisin_vars_cluster
__stop_raisin_vars_cluster:
.section raisin_marks_cluster,"a",@progbits
.globl __stop_raisin_marks_cluster
__stop_raisin_marks_cluster:
.section raisin_vars_load,"aw",@progbits
.globl __stop_raisin_vars_load
__stop_raisin_vars_load:
.section raisin_marks_load,"a",@progbits
.globl __stop_raisin_marks_load
__stop_raisin_marks_load:
