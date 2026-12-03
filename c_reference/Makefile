# QnxPageSlab — QNX Neutrino 8.0 & Host POSIX Makefile
CC_QNX_ARM64 := qcc -Vgcc_ntoaarch64le
CC_QNX_X64   := qcc -Vgcc_ntox86_64
CC_HOST      := gcc

CFLAGS := -std=c11 -O2 -Wall -Wextra -Werror

.PHONY: qnx-arm64 qnx-x64 host clean

qnx-arm64:
	$(CC_QNX_ARM64) $(CFLAGS) -o tlsf_shm_test tlsf_shm_allocator.c

qnx-x64:
	$(CC_QNX_X64) $(CFLAGS) -o tlsf_shm_test tlsf_shm_allocator.c

host:
	$(CC_HOST) $(CFLAGS) -o tlsf_shm_test tlsf_shm_allocator.c

clean:
	rm -f tlsf_shm_test tlsf_shm_test.exe
