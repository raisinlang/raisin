# V8 reads the start of this section (what the garbage collector knows of its types).
# LLVM's linker makes that name by itself, and Zig's own doesn't (watch.zig).
.section gc_info_section,"aw",@progbits
.globl __start_gc_info_section
__start_gc_info_section:
