import { commands, sh } from '../src/commands.ts';

export default [
  commands(['gcc-alpine', 'gcc-debian'], {
    version: 'gcc --version | head -n 1; ld --version | head -n 1; make --version | head -n 1',
    preprocess: 'echo "#define A 6\nint x = A * 7;" | gcc -E -P -',
    assembly: sh`echo 'int f(int a) { return a * 2 + 1; }' | gcc -O2 -S -x c - -o - | grep -v '^\s*\.' `,
    hello: 'gcc -o hello hello.c; ./hello a b; echo $?',
    static: 'gcc -O2 -static -o hello hello.c; ./hello; ldd ./hello 2>&1 | grep -c -i -E "not a|statically"',
    threads: 'gcc -O2 -pthread -o threads threads.c; ./threads',
    exceptions: 'g++ -std=c++20 -O1 -o exceptions exceptions.cpp; ./exceptions',
    error: 'printf "int main(void) { return x; }\\n" >bad.c; LC_ALL=C gcc bad.c; echo $?',
    make: 'make -j2 -f Makefile | sort; ./program; make -f Makefile; touch one.c; make -f Makefile; make clean -f Makefile',
    'shared-library': sh`
      echo 'int twice(int n) { return n * 2; }' >twice.c; gcc -shared -fPIC -o libtwice.so twice.c
      printf '#include <stdio.h>\n#include <dlfcn.h>\nint twice(int);\nint main(void) { int (*f)(int) = (int (*)(int))dlsym(dlopen("./libtwice.so", RTLD_NOW), "twice"); printf("%%d %%d\\n", twice(4), f(5)); }\n' >main.c
      gcc -o main main.c -L. -ltwice -Wl,-rpath,. -ldl; ./main; ar rcs libt.a twice.c; ar t libt.a; nm -D libtwice.so | grep -w twice | cut -d' ' -f2-
    `,
    'compile-c': { benchmark: 'Compiles a C program 5 times', run: 'for i in 1 2 3 4 5; do gcc -O2 -pthread -o threads threads.c; done; ./threads' },
    'compile-c++': { benchmark: 'Compiles C++ with templates', run: 'g++ -std=c++20 -O2 -o exceptions exceptions.cpp; ./exceptions | tail -n 1' },
  }, { files: ['Makefile', 'exceptions.cpp', 'hello.c', 'threads.c'] }),

  // Small enough to compile a program each time it starts.
  commands('tcc', {
    version: ['tcc', '-v'],
    // It has no stdatomic.h, so threads.c is not for it.
    run: 'tcc -run hello.c a; echo $?; tcc -o hello hello.c && ./hello a b',
    script: sh`printf '#!/usr/bin/tcc -run\n#include <stdio.h>\nint main(void) { puts("a script in C"); }\n' >script.c; chmod +x script.c; ./script.c`,
  }, { files: ['hello.c'] }),
];
