// Threads: how they start and end, and what belongs to each of them.
// QEMU adds a thread of its own to every process.
// wrong in qemu: list_in_proc detached
// limit: 60
#include "threads.h"
#include <sys/prctl.h>
#include <threads.h>

static void *add_one(void *number) { return (void *)((long)number + 1); }

TEST(create_and_join) {
    pthread_t thread;
    void *value;
    SHOW_ERROR(pthread_create(&thread, NULL, add_one, (void *)41));
    SHOW_ERROR(pthread_join(thread, &value));
    say("it returned %ld", (long)value);
}

__attribute__((noinline)) static void leave(long value) { pthread_exit((void *)value); }

static void *leave_early(UNUSED void *nothing) {
    leave(7);
    return (void *)8;
}

TEST(ending_in_a_function) { say("%ld", join(start(leave_early, 0))); }

static int count_threads(void) {
    DIR *folder = opendir("/proc/self/task");
    if (!folder) return -1;
    int count = 0;
    for (struct dirent *entry; (entry = readdir(folder));) count += entry->d_name[0] != '.';
    closedir(folder);
    return count;
}

static pid_t process, parent;
static void *look_at_ids(UNUSED void *nothing) {
    say("the other one: same process %d, same parent %d, own number %d", getpid() == process, getppid() == parent, gettid() != process);
    return NULL;
}

TEST(numbers) {
    process = getpid();
    parent = getppid();
    say("the first thread has the number of the process: %d", gettid() == process);
    join(start(look_at_ids, 0));
}

static Gate go;
static void *wait_at_gate(void *number) {
    await(go);
    return number;
}

TEST(list_in_proc) {
    go = gate();
    // One that has been joined can still be in the list for a moment.
    say("one thread: %d", SOON(count_threads() == 1));
    pthread_t one = start(wait_at_gate, 1), two = start(wait_at_gate, 2);
    say("with two more: %d", count_threads());
    give(go);
    give(go);
    say("they returned %ld", join(one) + join(two));
    say("only one is left: %d", SOON(count_threads() == 1));
    close_gate(go);
}

static pthread_barrier_t all_here;
static void *meet(void *number) {
    pthread_barrier_wait(&all_here);
    return (void *)((long)number * 2);
}

TEST(hundred_threads) {
    pthread_t threads[100];
    pthread_barrier_init(&all_here, NULL, 101);
    for (int i = 0; i < 100; i++) threads[i] = start(meet, i);
    pthread_barrier_wait(&all_here);
    say("all of them were there at the same time");
    long sum = 0;
    for (int i = 0; i < 100; i++) sum += join(threads[i]);
    say("sum %ld", sum);
    pthread_barrier_destroy(&all_here);
}

TEST(one_after_another) {
    long sum = 0;
    for (int i = 0; i < 200; i++) sum += join(start(add_one, i));
    say("sum %ld", sum);
}

static atomic_int counter;
static void *count(UNUSED void *nothing) {
    counter++;
    return NULL;
}

// The library frees the stack of these threads while they still run on it.
TEST(detached) {
    counter = 0;
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    pthread_attr_setdetachstate(&attributes, PTHREAD_CREATE_DETACHED);
    for (int i = 0; i < 25; i++) {
        pthread_t thread;
        pthread_create(&thread, &attributes, count, NULL);
        pthread_detach(start(count, 0));
    }
    pthread_attr_destroy(&attributes);
    say("all have run: %d", SOON(counter == 50));
    say("all are gone: %d", SOON(count_threads() == 1));
}

TEST(joining_later) {
    go = gate();
    pthread_t thread = start(wait_at_gate, 5);
    void *value;
    SHOW_ERROR(pthread_tryjoin_np(thread, &value));
    struct timespec limit = from_now(CLOCK_REALTIME, 30);
    SHOW_ERROR(pthread_timedjoin_np(thread, &value, &limit));
    give(go);
    limit = from_now(CLOCK_REALTIME, 15000);
    SHOW_ERROR(pthread_timedjoin_np(thread, &value, &limit));
    say("it returned %ld", (long)value);
    close_gate(go);
}

__attribute__((noinline)) static void *use_stack(void *size) {
    volatile char *block = __builtin_alloca((size_t)size);
    long sum = 0;
    for (size_t i = 0; i < (size_t)size; i += 1024) block[i] = 1;
    for (size_t i = 0; i < (size_t)size; i += 1024) sum += block[i];
    return (void *)sum;
}

TEST(size_of_the_stack) {
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    SHOW_ERROR(pthread_attr_setstacksize(&attributes, 100));
    SHOW_ERROR(pthread_attr_setstacksize(&attributes, 16 << 20));
    pthread_t thread;
    SHOW_ERROR(pthread_create(&thread, &attributes, use_stack, (void *)(15 << 20)));
    say("it used %ld KB", join(thread));
    pthread_attr_destroy(&attributes);
}

static char *own_stack;
static void *look_at_stack(UNUSED void *nothing) {
    char here;
    return (void *)(long)(&here >= own_stack && &here < own_stack + 256 * 1024);
}

TEST(stack_from_the_program) {
    own_stack = mmap(NULL, 256 * 1024, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    pthread_attr_t attributes;
    pthread_attr_init(&attributes);
    SHOW_ERROR(pthread_attr_setstack(&attributes, own_stack, 256 * 1024));
    pthread_t thread;
    SHOW_ERROR(pthread_create(&thread, &attributes, look_at_stack, NULL));
    say("the thread ran on it: %ld", join(thread));
    pthread_attr_destroy(&attributes);
    munmap(own_stack, 256 * 1024);
}

static void *find_stack(UNUSED void *nothing) {
    pthread_attr_t attributes;
    int error = pthread_getattr_np(pthread_self(), &attributes);
    if (error) say("pthread_getattr_np: %s", error_name(error));
    char *lowest, here;
    size_t size;
    pthread_attr_getstack(&attributes, (void **)&lowest, &size);
    pthread_attr_destroy(&attributes);
    return (void *)(long)(&here >= lowest && &here < lowest + size);
}

// Garbage collectors and checks for deep recursion ask for this. For the first thread, glibc
// reads /proc/self/maps, and musl tries with mremap which pages exist.
TEST(finding_the_stack) {
    say("the first thread: %ld", (long)find_stack(NULL));
    say("another thread: %ld", join(start(find_stack, 0)));
}

static void *change_errno(UNUSED void *nothing) {
    int before = errno;
    close(-1);
    return (void *)(long)(before == 0 && errno == EBADF);
}

TEST(own_errno) {
    errno = ENOENT;
    say("the thread has its own: %ld", join(start(change_errno, 0)));
    say("the first thread still has %s", error_name(errno));
}

static _Thread_local int number = 7;
static _Thread_local char zeros[100000];
static _Thread_local _Alignas(64) char aligned = 1;

static void *use_variables(void *change) {
    int wrong = 0;
    for (int i = 0; i < COUNT(zeros); i++) wrong += zeros[i] != 0;
    say("  number %d, %d of the zeros are wrong, aligned %d", number, wrong, (uintptr_t)&aligned % 64 == 0 && aligned == 1);
    number += (long)change;
    memset(zeros, 1, sizeof zeros);
    return (void *)(long)number;
}

TEST(thread_local_variables) {
    number = 1;
    say("one thread returns %ld", join(start(use_variables, 10)));
    say("the next one returns %ld", join(start(use_variables, 20)));
    say("the first thread has %d", number);
    number = 7;
}

static pthread_key_t key;
static void say_value(void *value) { say("  destructor: %ld", (long)value); }

static void *set_value(void *value) {
    say("  at first: %ld", (long)pthread_getspecific(key));
    pthread_setspecific(key, value);
    return pthread_getspecific(key);
}

TEST(keys) {
    SHOW_ERROR(pthread_key_create(&key, say_value));
    pthread_setspecific(key, (void *)1);
    say("%ld", join(start(set_value, 2)));
    say("without a value, there is no destructor: %ld", join(start(set_value, 0)));
    say("the first thread still has %ld", (long)pthread_getspecific(key));
    SHOW_ERROR(pthread_key_delete(key));
}

static void set_again(void *value) {
    counter++;
    pthread_setspecific(key, value);
}

TEST(destructor_that_sets_the_value_again) {
    counter = 0;
    pthread_key_create(&key, set_again);
    join(start(set_value, 1));
    say("the destructor ran %d times", counter);
    pthread_key_delete(key);
}

static int prepared;
static void prepare(void) {
    sleep_ms(20);
    counter++;
    prepared = 1;
}

static void *use_prepared(void *once) {
    pthread_barrier_wait(&all_here);
    pthread_once(once, prepare);
    return (void *)(long)prepared;
}

TEST(once) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    counter = 0;
    pthread_barrier_init(&all_here, NULL, 10);
    pthread_t threads[10];
    for (int i = 0; i < 10; i++) threads[i] = start(use_prepared, (long)&once);
    long ready = 0;
    for (int i = 0; i < 10; i++) ready += join(threads[i]);
    say("it ran %d time, and %ld threads waited for it", counter, ready);
    pthread_barrier_destroy(&all_here);
}

static const char *name_in_proc(pid_t thread) {
    static char path[64];
    snprintf(path, sizeof path, "/proc/self/task/%d/comm", thread);
    static char name[16];
    snprintf(name, sizeof name, "%.15s", read_file(path));
    name[strcspn(name, "\n")] = 0;
    return name;
}

static atomic_int thread_number;
static Gate named;
static void *have_a_name(UNUSED void *nothing) {
    char name[16];
    pthread_getname_np(pthread_self(), name, sizeof name);
    say("  a new thread has the name of the one that started it: %s", name);
    SHOW_ERROR(pthread_setname_np(pthread_self(), "worker 1"));
    say("  %s", name_in_proc(gettid()));
    thread_number = gettid();
    give(named);
    await(go);
    prctl(PR_GET_NAME, name);
    say("  the first thread has renamed it: %s", name);
    return NULL;
}

TEST(names) {
    go = gate();
    named = gate();
    char before[16];
    prctl(PR_GET_NAME, before);
    prctl(PR_SET_NAME, "first");
    pthread_t thread = start(have_a_name, 0);
    await(named);
    say("the first thread is still called %s", name_in_proc(getpid()));
    SHOW_ERROR(pthread_setname_np(thread, "worker 2"));
    SHOW_ERROR(pthread_setname_np(thread, "a very long name"));
    say("%s", name_in_proc(thread_number));
    give(go);
    join(thread);
    prctl(PR_SET_NAME, before);
    close_gate(go);
    close_gate(named);
}

static pthread_t first_thread;
static void *outlive(UNUSED void *nothing) {
    say("  the first thread has ended with %ld", join(first_thread));
    say("  the number of the process is still in use: %d", kill(getpid(), 0) == 0);
    return NULL;
}

TEST(first_thread_ends_first) {
    say("%s", outcome(FORK(first_thread = pthread_self(); start(outlive, 0); pthread_exit((void *)5))));
}

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t never = PTHREAD_COND_INITIALIZER;
static void *do_something_forever(void *what) {
    counter++;
    switch ((long)what) {
        case 0: for (;;) sleep(100);
        case 1: for (;;) await(go);
        case 2: pthread_mutex_lock(&mutex); for (;;) pthread_cond_wait(&never, &mutex);
        case 3: for (;;) poll(NULL, 0, -1);
        case 4: for (;;) counter++;
        case 5: for (;;) sched_yield();
    }
    return NULL;
}

static void start_all_kinds(void) {
    counter = 0;
    for (int i = 0; i < 6; i++) start(do_something_forever, i);
    while (counter < 6) sched_yield();
}

static void *end_process(void *code) { exit((long)code); }
static void say_goodbye(void) { say("  atexit"); }

TEST(process_ends_while_threads_run) {
    go = gate();
    say("the first thread calls exit: %s", outcome(FORK(start_all_kinds(); exit(3))));
    say("another thread calls exit: %s", outcome(FORK(atexit(say_goodbye); start_all_kinds(); join(start(end_process, 4)))));
    say("killed: %s", outcome(FORK(start_all_kinds(); kill(getpid(), SIGKILL); pause())));
    close_gate(go);
}

static void *write_to_nowhere(UNUSED void *nothing) {
    *(volatile int *)0xd0000000 = 1;
    return NULL;
}

TEST(crash_in_a_thread) {
    go = gate();
    say("%s", outcome(FORK(start_all_kinds(); join(start(write_to_nowhere, 0)))));
    close_gate(go);
}

// The threads and the process end at the same moment.
TEST(ending_together) {
    int right = 0;
    for (int i = 0; i < 30; i++) {
        pid_t child = FORK(for (int j = 0; j < 5; j++) start(add_one, j); _exit(9));
        right += !strcmp(outcome(child), "exit 9");
    }
    say("%d of 30 processes returned the right code", right);
}

static mtx_t c11_mutex;
static cnd_t c11_condition;
static once_flag c11_once = ONCE_FLAG_INIT;
static tss_t c11_key;
static int c11_ready;

static void c11_prepare(void) { say("  call_once"); }
static int c11_thread(void *argument) {
    call_once(&c11_once, c11_prepare);
    tss_set(c11_key, (void *)9);
    mtx_lock(&c11_mutex);
    c11_ready = 1;
    cnd_signal(&c11_condition);
    mtx_unlock(&c11_mutex);
    thrd_yield();
    thrd_exit(*(int *)argument * 2);
}

TEST(c11_threads) {
    int argument = 21, value = 0;
    thrd_t thread;
    c11_ready = 0;
    tss_create(&c11_key, say_value);
    mtx_init(&c11_mutex, mtx_timed);
    cnd_init(&c11_condition);
    mtx_lock(&c11_mutex);
    say("a second lock: busy %d", mtx_trylock(&c11_mutex) == thrd_busy);
    int created = thrd_create(&thread, c11_thread, &argument);
    while (!c11_ready) cnd_wait(&c11_condition, &c11_mutex);
    mtx_unlock(&c11_mutex);
    int joined = thrd_join(thread, &value);
    say("thrd_create: %d, thrd_join: %d", created == thrd_success, joined == thrd_success);
    say("it returned %d", value);
    struct timespec limit = from_now(CLOCK_REALTIME, 20);
    mtx_lock(&c11_mutex);
    int waited;
    do waited = cnd_timedwait(&c11_condition, &c11_mutex, &limit);
    while (waited == thrd_success);
    say("waiting for nothing: timed out %d", waited == thrd_timedout);
    mtx_unlock(&c11_mutex);
    say("thrd_sleep: %d", thrd_sleep(&(struct timespec){0, 1000000}, NULL));
    tss_delete(c11_key);
    cnd_destroy(&c11_condition);
    mtx_destroy(&c11_mutex);
}
