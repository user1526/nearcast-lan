// Only the app's private socket to the bundled manager reaches this worker.
// There is deliberately no command-line Keychain mode, URL or browser API.
#ifdef NEARCAST_CROSS
#include "standalone.h"
typedef int OSStatus;
typedef const void *CFTypeRef, *CFDictionaryRef;
enum { errSecSuccess = 0, errSecItemNotFound = -25300, errSecDuplicateItem = -25299 };
extern const void * const kSecClass, * const kSecClassGenericPassword,
    * const kSecAttrService, * const kSecAttrAccount, * const kSecReturnData, * const kSecValueData;
extern OSStatus SecItemCopyMatching(CFDictionaryRef, CFTypeRef *);
extern OSStatus SecItemAdd(CFDictionaryRef, CFTypeRef *);
extern OSStatus SecItemUpdate(CFDictionaryRef, CFDictionaryRef);
extern OSStatus SecItemDelete(CFDictionaryRef);
#else
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#endif
#include <errno.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static BOOL validRecord(const char *record) {
    size_t digits = strspn(record, "0123456789");
    if (!digits || digits > 16 || record[digits] != ':') return NO;
    const char *key = record + digits + 1;
    return strlen(key) == 43 &&
        strspn(key, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == 43;
}

// Default macOS keychain, no synchronizable attribute, shared access group
// or custom ACL. Service and account are public. Only kSecValueData holds
// the device credential and its absolute expiration (zero for permanent).
static const char *perform(char *request, char answer[96]) {
    char *operation = strsep(&request, " ");
    char *account = strsep(&request, " ");
    if (!account || strncmp(account, "https://", 8)) return "fail\n";
    const char *hash = account + 8 + strspn(account + 8, ".:0123456789");
    if (*hash != '|' || strlen(++hash) != 64 || strspn(hash, "0123456789ABCDEF") != 64)
        return "fail\n";
    NSString *name = [NSString stringWithUTF8String:account];
    if (!name) return "fail\n";
    id service = @"lan.nearcast.desktop.guest.v1";
    id item = (__bridge id)kSecClassGenericPassword;
    NSDictionary *query = @{
        (__bridge id)kSecClass: item, (__bridge id)kSecAttrService: service,
        (__bridge id)kSecAttrAccount: name,
    };
    if (!strcmp(operation, "get") && !request) {
        CFTypeRef result = NULL;
        OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)@{
            (__bridge id)kSecClass: item, (__bridge id)kSecAttrService: service,
            (__bridge id)kSecAttrAccount: name, (__bridge id)kSecReturnData: @YES,
        }, &result);
        NSData *data = (__bridge_transfer NSData *)result;
        if (status == errSecItemNotFound) return "miss\n";
        if (status != errSecSuccess || ![data isKindOfClass:NSData.class] ||
            !data.length || data.length > 60) return "fail\n";
        char record[61] = {0};
        memcpy(record, data.bytes, data.length);
        if (strlen(record) != data.length || !validRecord(record)) return "fail\n";
        snprintf(answer, 96, "value %s\n", record);
        return answer;
    }
    if (!strcmp(operation, "del") && !request) {
        OSStatus status = SecItemDelete((__bridge CFDictionaryRef)query);
        return status == errSecSuccess || status == errSecItemNotFound ? "ok\n" : "fail\n";
    }
    if (!strcmp(operation, "put") && request && validRecord(request)) {
        NSData *data = [NSData dataWithBytes:request length:strlen(request)];
        OSStatus status = SecItemAdd((__bridge CFDictionaryRef)@{
            (__bridge id)kSecClass: item, (__bridge id)kSecAttrService: service,
            (__bridge id)kSecAttrAccount: name, (__bridge id)kSecValueData: data,
        }, NULL);
        if (status == errSecDuplicateItem)
            status = SecItemUpdate((__bridge CFDictionaryRef)query,
                (__bridge CFDictionaryRef)@{ (__bridge id)kSecValueData: data });
        return status == errSecSuccess ? "ok\n" : "fail\n";
    }
    return "fail\n";
}

static void *worker(void *context) {
    int fd = (int)(intptr_t)context;
    FILE *input = fdopen(fd, "r");
    if (!input) { close(fd); return NULL; }
    char line[256], answer[96];
    while (fgets(line, sizeof line, input)) {
        char *end = strchr(line, '\n');
        if (!end) break;
        *end = 0;
        @autoreleasepool {
            const char *reply = perform(line, answer);
            size_t size = strlen(reply);
            if (write(fd, reply, size) != (ssize_t)size) break;
        }
    }
    fclose(input);
    return NULL;
}

void startKeychainWorker(int fd) {
    pthread_t thread;
    if (pthread_create(&thread, NULL, worker, (void *)(intptr_t)fd)) close(fd);
    else pthread_detach(thread);
}
