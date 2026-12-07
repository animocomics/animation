#include <stdint.h>
#include <string.h>
/* Return-ish safe defaults; nothing here touches NSS state. */
static char g_modlist[512];
static char g_lock[64];
static int  g_slot[64];
static int  g_cert[64];
static char g_name[32] = "stub";
static char g_certlist[64];
static int  g_generic[64];

int32_t NSS_VersionCheck(const char *v) { (void)v; return 0; }
int32_t NSS_InitReadWrite(const char *d) { (void)d; return -1; }
int32_t NSS_NoDB_Init(const char *d) { (void)d; return -1; }
int32_t NSS_SetAlgorithmPolicy(uint32_t a, uint32_t b, uint32_t c, uint32_t d) { (void)a;(void)b;(void)c;(void)d; return -1; }
void   *CERT_GetDefaultCertDB(void) { return g_cert; }
void    CERT_DestroyCertList(void *l) { (void)l; }
void    CERT_DestroyCertificate(void *c) { (void)c; }
void   *CERT_DupCertificate(void *c) { return c; }
void   *CERT_CreateSubjectCertList(void *a, void *b, void *c, int64_t d, int32_t e) { (void)a;(void)b;(void)c;(void)d;(void)e; return 0; }
void   *CERT_FindCertByDERCert(void *a, void *b) { (void)a;(void)b; return 0; }
int32_t CERT_GetCertTrust(const void *c, void *t) { (void)c;(void)t; return -1; }
int32_t CERT_IsUserCert(void *c) { (void)c; return 0; }
void   *PK11_GetInternalKeySlot(void) { return g_slot; }
void    PK11_FreeSlot(void *s) { (void)s; }
void   *PK11_ReferenceSlot(void *s) { return s; }
int32_t PK11_IsPresent(void *s) { (void)s; return 0; }
int32_t PK11_NeedUserInit(void *s) { (void)s; return 0; }
int32_t PK11_InitPin(void *s, const char *a, const char *b) { (void)s;(void)a;(void)b; return -1; }
void   *PK11_GetTokenName(void *s) { (void)s; return g_name; }
void   *PK11_GetModule(void *s) { (void)s; return 0; }
int32_t PK11_HasRootCerts(void *s) { (void)s; return 0; }
int32_t PK11_HasAttributeSet(void *a, void *b, int32_t c) { (void)a;(void)b;(void)c; return 0; }
void   *PK11_ListCerts(int32_t t, void *a) { (void)t;(void)a; return g_certlist; }
void   *PK11_FindCertInSlot(void *s, void *d, void *a) { (void)s;(void)d;(void)a; return 0; }
void   *PK11_FindGenericObjects(void *s, void *a) { (void)s;(void)a; return 0; }
void   *PK11_GetNextGenericObject(void *o) { (void)o; return 0; }
void    PK11_DestroyGenericObjects(void *o) { (void)o; }
int32_t PK11_ReadRawAttribute(void *a, void *b, void *c, void *d) { (void)a;(void)b;(void)c;(void)d; return -1; }
void   *SECITEM_AllocItem(void *a, void *i, uint32_t n) { (void)a;(void)i;(void)n; return 0; }
void    SECITEM_FreeItem(void *i, int32_t f) { (void)i;(void)f; }
void   *SECMOD_GetDefaultModuleList(void) { return g_modlist; }
void   *SECMOD_GetDefaultModuleListLock(void) { return g_lock; }
int32_t SECMOD_GetReadLock(void *l) { (void)l; return 0; }
void    SECMOD_ReleaseReadLock(void *l) { (void)l; }
void    SECMOD_DestroyModule(void *m) { (void)m; }
void   *SECMOD_LoadUserModule(char *a, void *b, int32_t c) { (void)a;(void)b;(void)c; return 0; }
void PK11_SetPasswordFunc(void *f) { (void)f; }
