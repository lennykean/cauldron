// Gives the tests the numbers and structures that they have on arm64. The compiler reads this
// before each test. Without it, control messages would have shorter headers here, and what a test
// prints about them would differ from Linux for no good reason.
#pragma once
#define _GNU_SOURCE
#include <stdint.h>
#include <sys/socket.h>

// `struct ifreq` holds two addresses in memory. They make it longer on arm64.
#define long long long
#include <net/if.h>
#undef long

struct cmsghdr_arm64 {
    uint64_t cmsg_len;
    int cmsg_level;
    int cmsg_type;
};
#define cmsghdr cmsghdr_arm64

#undef __CMSG_LEN
#define __CMSG_LEN(message) (((message)->cmsg_len + 7) & ~7ull)
#undef CMSG_ALIGN
#define CMSG_ALIGN(length) (((length) + 7) & ~(size_t)7)

// musl has other numbers for these on 32 bits, because of the size that `time_t` once had.
#undef SO_RCVTIMEO
#undef SO_SNDTIMEO
#undef SO_TIMESTAMP
#undef SO_TIMESTAMPNS
#undef SO_TIMESTAMPING
#define SO_RCVTIMEO 20
#define SO_SNDTIMEO 21
#define SO_TIMESTAMP 29
#define SO_TIMESTAMPNS 35
#define SO_TIMESTAMPING 37
