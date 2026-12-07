/* Minimal NSPR stubs: only the symbols chromium's binary imports. */
#include <stdint.h>
static int32_t g_err = 0;
int32_t PR_GetError(void) { return g_err; }
int32_t PR_GetOSError(void) { return 0; }
int32_t PR_GetErrorTextLength(void) { return 0; }
int32_t PR_GetErrorText(char *buf) { if (buf) buf[0] = 0; return 0; }
int32_t PR_Init(int a, int b, int c) { (void)a;(void)b;(void)c; return 0; }
int64_t PR_Now(void) { return (int64_t)1700000000 * 1000000; }
