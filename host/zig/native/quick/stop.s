# Zig's own linker doesn't make the names __start_SECTION and __stop_SECTION: this is linked
# after all that has something in these sections, those of a base (../own.zig).
.section raisin_vars_base,"aw",@progbits
.globl __stop_raisin_vars_base
__stop_raisin_vars_base:
.section raisin_marks_base,"a",@progbits
.globl __stop_raisin_marks_base
__stop_raisin_marks_base:
