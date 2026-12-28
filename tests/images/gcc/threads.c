// Threads that share a counter and a queue.
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>

static pthread_mutex_t mutex = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t changed = PTHREAD_COND_INITIALIZER;
static int queue[10], length, taken;
static long sum;
static atomic_int counter;
static _Thread_local int mine;

static void *consume(void *unused) {
    for (;;) {
        pthread_mutex_lock(&mutex);
        while (length == 0 && taken < 1000) pthread_cond_wait(&changed, &mutex);
        if (taken >= 1000) {
            pthread_mutex_unlock(&mutex);
            return unused;
        }
        sum += queue[--length];
        taken++;
        mine++;
        pthread_cond_broadcast(&changed);
        pthread_mutex_unlock(&mutex);
        atomic_fetch_add(&counter, 1);
    }
}

int main(void) {
    pthread_t threads[4];
    for (int i = 0; i < 4; i++) pthread_create(&threads[i], NULL, consume, NULL);
    for (int i = 1; i <= 1000; i++) {
        pthread_mutex_lock(&mutex);
        while (length == 10) pthread_cond_wait(&changed, &mutex);
        queue[length++] = i;
        pthread_cond_broadcast(&changed);
        pthread_mutex_unlock(&mutex);
    }
    for (int i = 0; i < 4; i++) pthread_join(threads[i], NULL);
    printf("%ld %d %d\n", sum, atomic_load(&counter), mine);
}
