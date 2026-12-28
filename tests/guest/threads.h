// What the programs about threads share.
#pragma once
#include "test.h"
#include <pthread.h>
#include <stdatomic.h>

typedef void *ThreadFunction(void *argument);

UNUSED static pthread_t start(ThreadFunction *function, long argument) {
    pthread_t thread = 0;
    int error = pthread_create(&thread, NULL, function, (void *)argument);
    if (error) say("pthread_create: %s", error_name(error));
    return thread;
}

UNUSED static long join(pthread_t thread) {
    void *value = NULL;
    int error = pthread_join(thread, &value);
    if (error) say("pthread_join: %s", error_name(error));
    return (long)value;
}

// For functions that return an error instead of storing it in errno.
#define SHOW_ERROR(call) say("%s: %s", #call, error_name(call))

// A moment for pthread_mutex_timedlock and similar functions.
UNUSED static struct timespec from_now(clockid_t clock, int milliseconds) {
    struct timespec time;
    clock_gettime(clock, &time);
    time.tv_sec += milliseconds / 1000;
    time.tv_nsec += milliseconds % 1000 * 1000000L;
    if (time.tv_nsec >= 1000000000) {
        time.tv_nsec -= 1000000000;
        time.tv_sec++;
    }
    return time;
}
