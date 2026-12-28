#include <stdio.h>
#include <pthread.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

struct point { int x, y; };

static int add(struct point *p, int n) {
    int sum = p->x + p->y;
    sum += n;
    return sum;
}

static void *work(void *arg) {
    struct point p = {1, 2};
    int *total = arg;
    for (int i = 0; i < 3; i++)
        *total = add(&p, *total);
    return NULL;
}

// For those who attach to it. Where Yama only lets parents debug a program, it has to say that others may.
static void wait_for_somebody(void) {
    prctl(PR_SET_PTRACER, PR_SET_PTRACER_ANY, 0, 0, 0);
    for (;;) usleep(10000);
}

int main(int argc, char **argv) {
    if (argc > 1 && !strcmp(argv[1], "wait")) wait_for_somebody();
    int total = 0;
    pthread_t thread;
    pthread_create(&thread, NULL, work, &total);
    pthread_join(thread, NULL);
    printf("total %d\n", total);
    return 0;
}
