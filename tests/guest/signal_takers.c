// Every signal has to be taken by somebody, also if threads block it, unblock it, begin to
// wait for it or end at the moment when it comes. If one gets lost, the test hangs.
//
// How many rounds there are depends on the PC, so nothing says so.
#include "events.h"
#include "threads.h"
#include <sys/signalfd.h>

enum { TIME = 250 };

// At least some rounds, then for as long as there is time.
static bool go_on(int64_t start, int round) {
    return round < 50 || now_ms() - start < TIME;
}

static atomic_int taken;

static void count_signal(int) {
    taken++;
}

static sigset_t only(int signal) {
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, signal);
    return set;
}

// Blocks SIGUSR1 and lets a handler count it. Returns what was blocked before.
static sigset_t begin(void) {
    struct sigaction action = {.sa_handler = count_signal};
    MUST(sigaction(SIGUSR1, &action, NULL));
    sigset_t blocked = only(SIGUSR1), before;
    CHECK(pthread_sigmask(SIG_BLOCK, &blocked, &before) == 0);
    taken = 0;
    return before;
}

static void end(sigset_t before) {
    CHECK(pthread_sigmask(SIG_SETMASK, &before, NULL) == 0);
    signal(SIGUSR1, SIG_DFL);
}

// Lets a different moment pass each time, so that two threads meet at all points.
static void hesitate(int round) {
    for (volatile int i = 0; i < round * 7 % 400; i++) {}
}

// --- Two processes that only have a signal to wake each other

typedef void Wait(const sigset_t *mask);

static int epoll_set;

static void in_sigsuspend(const sigset_t *mask) { sigsuspend(mask); }
static void in_ppoll(const sigset_t *mask) { ppoll(NULL, 0, NULL, mask); }
static void in_pselect(const sigset_t *mask) { pselect(0, NULL, NULL, NULL, NULL, mask); }

static void in_epoll_pwait(const sigset_t *mask) {
    struct epoll_event event;
    epoll_pwait(epoll_set, &event, 1, -1, mask);
}

static void in_sigprocmask(const sigset_t *mask) {
    // The handler can also run between both calls. Then pause would not see it.
    sigset_t blocked;
    int before = taken;
    sigprocmask(SIG_SETMASK, mask, &blocked);
    if (taken == before) poll(NULL, 0, 1);
    sigprocmask(SIG_SETMASK, &blocked, NULL);
}

static void in_sigwaitinfo(const sigset_t *) {
    sigset_t wanted = only(SIGUSR1);
    if (sigwaitinfo(&wanted, NULL) == SIGUSR1) taken++;
}

static void in_signalfd(const sigset_t *) {
    sigset_t wanted = only(SIGUSR1);
    struct signalfd_siginfo info;
    int fd = MUST(signalfd(-1, &wanted, SFD_CLOEXEC));
    if (read(fd, &info, sizeof info) == sizeof info) taken++;
    close(fd);
}

static void in_poll_of_signalfd(const sigset_t *) {
    sigset_t wanted = only(SIGUSR1);
    struct signalfd_siginfo info;
    int fd = MUST(signalfd(-1, &wanted, SFD_CLOEXEC | SFD_NONBLOCK));
    struct pollfd one = {fd, POLLIN, 0};
    if (poll(&one, 1, -1) == 1 && read(fd, &info, sizeof info) == sizeof info) taken++;
    close(fd);
}

static void take_turns(const char *name, Wait *wait) {
    sigset_t before = begin();
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        for (int round = 0;; round++) {
            while (taken == round) wait(&before);
            hesitate(round);
            kill(parent, SIGUSR1);
        }
    }
    int64_t start = now_ms();
    int wrong = 0;
    for (int round = 0; go_on(start, round); round++) {
        kill(child, SIGUSR1);
        hesitate(round * 3);
        while (taken == round) wait(&before);
        wrong += taken != round + 1;
    }
    kill(child, SIGKILL);
    say("%s: wrong numbers of signals: %d, %s", name, wrong, outcome(child));
    end(before);
}

TEST(processes_take_turns) {
    epoll_set = MUST(epoll_create1(EPOLL_CLOEXEC));
    take_turns("sigsuspend", in_sigsuspend);
    take_turns("ppoll", in_ppoll);
    take_turns("pselect", in_pselect);
    take_turns("epoll_pwait", in_epoll_pwait);
    take_turns("sigprocmask", in_sigprocmask);
    take_turns("sigwaitinfo", in_sigwaitinfo);
    take_turns("signalfd", in_signalfd);
    take_turns("poll of a signalfd", in_poll_of_signalfd);
    close(epoll_set);
}

// --- Threads. The signal is for the process, so any thread that does not block it will do

static atomic_bool is_over;
static atomic_int rounds;

// Never blocks the signal, and sleeps all the time.
static void *always_there(void *) {
    sigset_t wanted = only(SIGUSR1);
    pthread_sigmask(SIG_UNBLOCK, &wanted, NULL);
    while (!is_over) poll(NULL, 0, -1);
    return NULL;
}

static void *sends(void *) {
    for (int round = 0; !is_over; round++) {
        while (rounds == round && !is_over) sched_yield();
        if (is_over) break;
        hesitate(round);
        kill(getpid(), SIGUSR1);
    }
    return NULL;
}

static void wait_until_taken(int round) {
    while (taken == round) sched_yield();
}

static void stop(pthread_t sleeper) {
    is_over = true;
    pthread_kill(sleeper, SIGUSR1);
    join(sleeper);
}

TEST(the_first_thread_blocks_it) {
    // The first thread is preferred. When it blocks the signal at that moment, the other has to
    // take it.
    sigset_t before = begin(), signal = only(SIGUSR1);
    is_over = false, rounds = 0;
    pthread_t sleeper = start(always_there, 0), sender = start(sends, 0);
    int64_t begun = now_ms();
    int wrong = 0;
    for (int round = 0; go_on(begun, round); round++) {
        pthread_sigmask(SIG_UNBLOCK, &signal, NULL);
        rounds++;
        hesitate(round * 3);
        pthread_sigmask(SIG_BLOCK, &signal, NULL);
        wait_until_taken(round);
        wrong += taken != round + 1;
    }
    stop(sleeper);
    join(sender);
    say("wrong numbers of signals: %d", wrong);
    end(before);
}

static atomic_int handled;

// Only ends when another thread has taken SIGUSR1.
static void block_and_wait(int) {
    wait_until_taken(handled);
    handled++;
}

TEST(a_handler_blocks_it) {
    // The handler of SIGUSR2 blocks SIGUSR1 as well, and both come at the same time.
    sigset_t before = begin(), both = only(SIGUSR1);
    sigaddset(&both, SIGUSR2);
    struct sigaction action = {.sa_handler = block_and_wait, .sa_mask = only(SIGUSR1)};
    MUST(sigaction(SIGUSR2, &action, NULL));
    is_over = false, rounds = 0, handled = 0;
    pthread_sigmask(SIG_BLOCK, &both, NULL);
    pthread_t sleeper = start(always_there, 0);
    pthread_sigmask(SIG_UNBLOCK, &both, NULL);
    pthread_t sender = start(sends, 0);
    int64_t begun = now_ms();
    int wrong = 0;
    for (int round = 0; go_on(begun, round); round++) {
        rounds++;
        hesitate(round * 3);
        pthread_kill(pthread_self(), SIGUSR2);
        wrong += taken != round + 1 || handled != round + 1;
    }
    stop(sleeper);
    join(sender);
    say("wrong numbers of signals: %d", wrong);
    signal(SIGUSR2, SIG_DFL);
    end(before);
}

static void *ends_soon(void *argument) {
    sigset_t wanted = only(SIGUSR1);
    pthread_sigmask(SIG_UNBLOCK, &wanted, NULL);
    if (argument) rounds++; // Now the signal is sent.
    hesitate((long)argument * 3);
    return NULL;
}

TEST(a_thread_ends) {
    // A thread that could take the signal ends when it comes.
    sigset_t before = begin();
    is_over = false, rounds = 0;
    // The first one makes room for those that end, before the one that stays.
    pthread_t first = start(ends_soon, 0), sleeper = start(always_there, 0), sender = start(sends, 0);
    join(first);
    int64_t begun = now_ms();
    int wrong = 0;
    for (int round = 0; go_on(begun, round); round++) {
        join(start(ends_soon, round + 1));
        wait_until_taken(round);
        wrong += taken != round + 1;
    }
    stop(sleeper);
    join(sender);
    say("wrong numbers of signals: %d", wrong);
    end(before);
}

// --- Signals with numbers, which several threads take in different ways

enum { SIGNALS = 5000 };

static atomic_int times_taken[SIGNALS];
static atomic_int numbers_taken;

static void note(int number) {
    if (number >= 0 && number < SIGNALS) times_taken[number]++;
    numbers_taken++;
}

static void note_in_handler(int, siginfo_t *info, void *) {
    note(info->si_value.sival_int);
}

static void *waits_in_sigwaitinfo(void *) {
    sigset_t wanted = only(SIGRTMIN);
    siginfo_t info;
    // With a time limit, so that it often begins and ends to wait.
    struct timespec limit = {0, 200000};
    while (!is_over) {
        if (sigtimedwait(&wanted, &info, &limit) == SIGRTMIN) note(info.si_value.sival_int);
    }
    return NULL;
}

static void *waits_in_epoll(void *argument) {
    int fd = (long)argument, set = MUST(epoll_create1(EPOLL_CLOEXEC));
    struct epoll_event event = {.events = EPOLLIN};
    MUST(epoll_ctl(set, EPOLL_CTL_ADD, fd, &event));
    while (!is_over) {
        struct signalfd_siginfo info[3];
        if (epoll_wait(set, &event, 1, 1) != 1) continue;
        ssize_t got = read(fd, info, sizeof info);
        for (int i = 0; i < got / (ssize_t)sizeof *info; i++) note(info[i].ssi_int);
    }
    close(set);
    return NULL;
}

static void *takes_with_a_handler(void *) {
    sigset_t wanted = only(SIGRTMIN);
    while (!is_over) {
        pthread_sigmask(SIG_UNBLOCK, &wanted, NULL);
        poll(NULL, 0, 1);
        pthread_sigmask(SIG_BLOCK, &wanted, NULL);
        sched_yield();
    }
    return NULL;
}

static void take_numbers(const char *name, ThreadFunction *first, ThreadFunction *second) {
    struct sigaction action = {.sa_sigaction = note_in_handler, .sa_flags = SA_SIGINFO};
    MUST(sigaction(SIGRTMIN, &action, NULL));
    sigset_t wanted = only(SIGRTMIN), before;
    pthread_sigmask(SIG_BLOCK, &wanted, &before);
    memset(times_taken, 0, sizeof times_taken);
    is_over = false, numbers_taken = 0;
    int fd = MUST(signalfd(-1, &wanted, SFD_CLOEXEC | SFD_NONBLOCK));
    pthread_t threads[4];
    for (int i = 0; i < 4; i++) threads[i] = start(i % 2 ? second : first, fd);
    pid_t parent = getpid(), child = MUST(fork());
    if (child == 0) {
        for (int number = 0; number < SIGNALS; number++) {
            // There may be too many that wait.
            while (sigqueue(parent, SIGRTMIN, (union sigval){.sival_int = number})) sleep_ms(1);
            hesitate(number);
        }
        _exit(0);
    }
    const char *how = outcome(child);
    bool have_all = SOON(numbers_taken >= SIGNALS);
    is_over = true;
    for (int i = 0; i < 4; i++) join(threads[i]);
    int wrong = 0;
    for (int number = 0; number < SIGNALS; number++) wrong += times_taken[number] != 1;
    say("%s: %s, all taken: %d, not exactly once: %d", name, how, have_all, wrong);
    close(fd);
    pthread_sigmask(SIG_SETMASK, &before, NULL);
    signal(SIGRTMIN, SIG_DFL);
}

TEST(each_signal_is_taken_once) {
    take_numbers("sigtimedwait", waits_in_sigwaitinfo, waits_in_sigwaitinfo);
    take_numbers("epoll with a signalfd", waits_in_epoll, waits_in_epoll);
    take_numbers("handlers", takes_with_a_handler, takes_with_a_handler);
    take_numbers("sigtimedwait and signalfd", waits_in_sigwaitinfo, waits_in_epoll);
    take_numbers("sigtimedwait and handlers", waits_in_sigwaitinfo, takes_with_a_handler);
}
