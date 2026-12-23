/*
 * Ambient Canvas sensor firmware (ESP32 + TCS34725 + PIR)
 *
 * Serves lux / correlated colour temperature / motion to a paired Google TV
 * running the Ambient Canvas app, plus a small local admin UI.
 *
 * Security model, stated plainly: this device speaks plaintext HTTP on the
 * local network. Admin credentials protect it from casual access by other
 * devices on the same LAN; they do not protect against an attacker who can
 * already sniff that LAN. Do not expose this device to the internet, and do not
 * port-forward to it.
 */

#include <WiFi.h>
#include <WebServer.h>
#include <Wire.h>
#include <ESPmDNS.h>
#include <WiFiManager.h>
#include <Preferences.h>
#include <Update.h>
#include <esp_ota_ops.h>
#include <esp_system.h>
#include <esp_timer.h>
#if __has_include(<esp_mac.h>)
#include <esp_mac.h>
#endif
#include <mbedtls/sha256.h>
#include <mbedtls/base64.h>
#include <stdarg.h>
#include <string.h>

/* ------------------------------------------------------------------ config */

/*
 * L65: dotted numbers, so an OTA upload can be compared with it and a
 * downgrade or a reinstall of the same build refused. Bump it for every build
 * that is uploaded over the air.
 */
static const char *FIRMWARE_VERSION = "7.0.0";
static const char *ADMIN_USER = "admin";
static const char *DEFAULT_ADMIN_PASSWORD = "changeme";
static const char *SETUP_PORTAL_SSID = "Ambient Setup";
static const size_t MIN_ADMIN_PASSWORD_LENGTH = 10;
/* L66: in bytes of UTF-8. Long enough for any sensible passphrase, short enough to bound the work. */
static const size_t MAX_ADMIN_PASSWORD_LENGTH = 128;
/* Must match SENSOR_NAME_MAX in src/lib/sensor-utils.ts. Counted in Unicode code points. */
static const size_t SENSOR_NAME_MAX = 24;
/* Must match SENSOR_NAME_SUFFIX in src/lib/sensor-utils.ts. */
static const char *SENSOR_NAME_SUFFIX = " - ambient tv sensor";
/* NVS marker: names stored under the current rules (the FW-11 repair has run once). */
static const uint8_t NAME_RULES_VERSION = 2;

static const int MOTION_PIN = 27;
/* M30: the TCS34725 breakout's LED pin. Held low (LED off) so it never lights the reading. */
static const int SENSOR_LED_PIN = 14;
static const int RESET_BUTTON_PIN = 26;

static const unsigned long RESET_HOLD_MS = 8000;
static const unsigned long AUTH_LOCK_MS = 60000;
static const uint8_t AUTH_MAX_FAILURES = 5;
/* L61: lockouts are kept per client address in a small table. */
static const size_t AUTH_CLIENT_SLOTS = 8;
/* L66: the longest Authorization value accepted, in base64 characters. */
static const size_t AUTH_B64_MAX = 1024;
/* L67: PBKDF2-HMAC-SHA256 work factor for the admin password. */
static const uint32_t PBKDF2_ITERATIONS = 10000;
/* L63: the largest JSON request body accepted. Every real one is well under 200 bytes. */
static const size_t MAX_JSON_BODY = 512;
static const unsigned long SENSOR_INTERVAL_MS = 250;
static const unsigned long SENSOR_RETRY_MS = 10000;
static const unsigned long SERIAL_INTERVAL_MS = 2000;
static const unsigned long OTA_HEALTH_DELAY_MS = 15000;
/* M26: a freshly installed image that is not healthy by now is rolled back. */
static const unsigned long OTA_ROLLBACK_DEADLINE_MS = 300000;
static const size_t PORTAL_KEY_LENGTH = 12;

/*
 * L63: the JSON write endpoints read their body in chunks into a fixed buffer
 * (WebServer's "raw" callback) instead of letting the server allocate the
 * whole body on the heap. The raw callback only reads a body correctly from
 * core 3.1.0 on; older cores keep the old whole-body path, capped at
 * MAX_JSON_BODY afterwards.
 */
#if defined(ESP_ARDUINO_VERSION) && defined(ESP_ARDUINO_VERSION_VAL)
#if ESP_ARDUINO_VERSION >= ESP_ARDUINO_VERSION_VAL(3, 1, 0)
#define AMBIENT_STREAM_JSON_BODY 1
#endif
#endif
#ifndef AMBIENT_STREAM_JSON_BODY
#define AMBIENT_STREAM_JSON_BODY 0
#endif

/* TCS34725 registers (datasheet), driven directly over I2C so nothing blocks. */
static const uint8_t TCS_ADDRESS = 0x29;
static const uint8_t TCS_COMMAND = 0x80;
static const uint8_t TCS_AUTO_INCREMENT = 0x20;
static const uint8_t TCS_REG_ENABLE = 0x00;
static const uint8_t TCS_REG_ATIME = 0x01;
static const uint8_t TCS_REG_CONTROL = 0x0F;
static const uint8_t TCS_REG_ID = 0x12;
static const uint8_t TCS_REG_STATUS = 0x13;
static const uint8_t TCS_REG_CDATAL = 0x14;
static const uint8_t TCS_ENABLE_PON = 0x01;
static const uint8_t TCS_ENABLE_AEN = 0x02;
static const uint8_t TCS_STATUS_AVALID = 0x01;

/* AMS design note DN40: lux and colour temperature from IR-compensated counts. */
static const float TCS_DEVICE_FACTOR = 310.0f;
static const float TCS_GLASS_ATTENUATION = 1.0f;  // open air, no cover glass
static const float TCS_R_COEF = 0.136f;
static const float TCS_G_COEF = 1.0f;
static const float TCS_B_COEF = -0.444f;
static const float TCS_CT_COEF = 3810.0f;
static const float TCS_CT_OFFSET = 1391.0f;

/* ------------------------------------------------------------------- types */

enum AuthResult { AUTH_OK, AUTH_LOCKED, AUTH_BAD, AUTH_MISSING };

struct AuthClient {
  bool used;
  uint32_t address;
  uint8_t failures;
  bool locked;
  unsigned long lockStartMs;
  unsigned long lastSeenMs;
};

enum JsonFieldResult { JSON_FIELD_FOUND, JSON_FIELD_MISSING, JSON_INVALID };

struct JsonCursor {
  const char *p;
  const char *end;
};

struct JsonOut {
  char *buf;
  size_t cap;
  size_t len;
  bool overflow;
};

/*
 * M29: auto-ranging steps, least to most sensitive. Integration is 2.4 ms per
 * cycle. The reading steps down when the clear channel nears saturation and
 * up when it would still be comfortably inside the next step's range.
 */
struct TcsRange {
  uint8_t cycles;
  uint8_t gainCode;
  uint8_t gain;
};

static const TcsRange TCS_RANGES[] = {
  { 42, 0x00, 1 },   // 101 ms, 1x: direct sun
  { 42, 0x01, 4 },   // 101 ms, 4x
  { 42, 0x02, 16 },  // 101 ms, 16x
  { 42, 0x03, 60 },  // 101 ms, 60x
  { 64, 0x03, 60 },  // 154 ms, 60x: a dark room
};
static const size_t TCS_RANGE_COUNT = sizeof(TCS_RANGES) / sizeof(TCS_RANGES[0]);

WebServer server(80);
Preferences preferences;

/* ------------------------------------------------------------------- state */

uint16_t currentLux = 0;
uint16_t currentTemp = 0;
bool isMotion = false;

float luxAverage = 0.0f;
float tempAverage = 0.0f;
bool haveFirstSample = false;

/* M28: whether the colour sensor answered; retried every SENSOR_RETRY_MS while it does not. */
bool tcsPresent = false;
size_t tcsRangeIndex = 2;
unsigned long tcsCycleStartMs = 0;
unsigned long tcsLastRetryMs = 0;

unsigned long lastReadTime = 0;
unsigned long lastMotionRead = 0;
unsigned long lastSerialPrint = 0;
unsigned long bootMillis = 0;
bool otaValidityMarked = false;
bool otaPendingVerify = false;
bool httpServerStarted = false;
bool mdnsStarted = false;

String macAddress = "";
String hostName = "";
String roomName = "New Sensor";
String pairedTvId = "";
String setupPortalKey = "";

/* FW-07 / L67: only a salted, stretched hash of the admin password is persisted. */
String adminPasswordHash = "";
String adminPasswordSalt = "";
/* 0 means a hash from older firmware: one salted SHA-256, upgraded at the next sign-in. */
uint32_t adminPasswordIterations = 0;
bool usingDefaultPassword = true;

/* SHA-256 of the last Authorization value that verified, so PBKDF2 runs once per session, not per request. */
bool authCacheValid = false;
unsigned char authCacheDigest[32] = {0};
unsigned char authDecodeBuffer[(AUTH_B64_MAX / 4) * 3 + 1];

/* FW-12 / L61: a start time plus a flag per client, never an absolute deadline. */
AuthClient authClients[AUTH_CLIENT_SLOTS];
unsigned long resetPressStartMs = 0;

/* The JSON body of the current write request (L63). */
char jsonBody[MAX_JSON_BODY + 1];
size_t jsonBodyLength = 0;
bool jsonBodyTooLarge = false;
bool jsonBodyAuthorised = false;
bool jsonBodyStreamed = false;

/* E11: replies are built here, not in heap Strings. */
char statusJsonBuffer[768];

/* OTA */
bool otaChecksumActive = false;
bool otaValidationFailed = false;
/* FW-19: true only once an image has been fully written, checked and finalised. */
bool otaImageReady = false;
String otaFailureReason = "";
char otaSha256Expected[65] = {0};
unsigned char otaSha256Digest[32] = {0};
mbedtls_sha256_context otaSha256Ctx;

/*
 * FW-08: explicit prototypes rather than relying on the Arduino builder's
 * generated ones, which are fragile and differ between arduino-cli,
 * PlatformIO and the IDE.
 */
void sendCors();
AuthResult checkAdminCredentials();
bool requireAdminAuth();
void eraseEverythingAndRestart();
bool requirePasswordRotationForSensitiveWrite();
size_t buildStatusJson(char *buf, size_t cap, bool pairedToRequester);
void handleOptions();
void handleRoot();
void sendStatus();
void handleRootJsonLegacy();
void handleStatus();
void handleAdminUi();
void handleRename();
void handlePair();
void handleUnpair();
void handleFactoryReset();
void handleAdminPasswordChange();
void handleSetupNetwork();
void handleJsonBodyStream();
void handleOtaFinish();
void handleOtaUpload();
void setupNetwork();
void setupMdns();
void updateMdnsTxt();
void onJsonPost(const char *path, WebServer::THandlerFunction handler);
String toHex(const unsigned char *data, size_t length);
void sha256Bytes(const unsigned char *data, size_t length, unsigned char out[32]);
String sha256Hex(const String &input);
void pbkdf2Sha256(const String &password, const String &salt, uint32_t iterations, unsigned char out[32]);
String randomSalt();
bool secureEquals(const String &a, const String &b);
bool secureEqualsBytes(const unsigned char *a, const unsigned char *b, size_t length);
void storeAdminPassword(const String &password);
bool verifyAdminPassword(const String &candidate);
bool isDefaultPasswordActive();
size_t utf8DecodeAt(const char *s, size_t length, size_t index, uint32_t *codePoint);
void appendUtf8(String &out, uint32_t codePoint);
bool isNameWhitespace(uint32_t codePoint);
bool isDroppedNameCodePoint(uint32_t codePoint);
String stripBroadcastSuffix(const String &name, bool repairLegacyDamage);
String sanitiseBareName(const String &raw);
String buildBroadcastName(const String &raw);
void jsonSkipWhitespace(JsonCursor &c);
bool jsonReadHex4(JsonCursor &c, uint32_t *value);
bool jsonReadString(JsonCursor &c, String *out);
bool jsonSkipValue(JsonCursor &c, int depth);
JsonFieldResult jsonFindStringField(const char *body, size_t length, const char *key, String *out);
void jsonOutInit(JsonOut &o, char *buf, size_t cap);
void jsonOutBytes(JsonOut &o, const char *s, size_t n);
void jsonOutRaw(JsonOut &o, const char *s);
void jsonOutString(JsonOut &o, const char *s, size_t n);
void jsonOutf(JsonOut &o, const char *fmt, ...);
bool isSafeIdentifier(const String &value);
bool requestIsJson();
void refuseJson(int code, const char *body);
bool beginJsonWrite(bool needsRotatedPassword);
bool bodyIsEmptyOrJsonObject();
uint32_t requestClientAddress();
AuthClient *findAuthClient(uint32_t address, bool create);
int parseVersion(const String &text, uint32_t parts[4]);
int compareVersions(const uint32_t a[4], int aCount, const uint32_t b[4], int bCount);
bool runningImagePendingVerify();
void serviceOtaHealthCheck();
String readStationMac();
String generatePortalKey();
String loadSetupPortalKey();
bool tcsWrite(uint8_t reg, uint8_t value);
bool tcsRead(uint8_t reg, uint8_t *out, size_t length);
bool tcsApplyRange();
bool tcsInit();
uint32_t tcsSaturation(const TcsRange &range);
void tcsMarkLost(const char *why);
void computeLight(uint16_t r, uint16_t g, uint16_t b, uint16_t c, const TcsRange &range, float *luxOut,
                  float *kelvinOut);
bool sensorReadingValid();
void serviceColourSensor();

/* ------------------------------------------------------------ small helpers */

String toHex(const unsigned char *data, size_t length) {
  String out;
  out.reserve(length * 2);
  char buf[3];
  for (size_t i = 0; i < length; i++) {
    snprintf(buf, sizeof(buf), "%02x", data[i]);
    out += buf;
  }
  return out;
}

/*
 * FW-03: mbedtls_sha256_starts_ret / _update_ret / _finish_ret DO NOT EXIST in
 * the mbedTLS bundled with current Arduino-ESP32 (3.x, ESP-IDF 5.4, mbedTLS
 * 3.6). They were a transitional 2.7-era naming that has since been removed, so
 * this firmware did not compile at all. The unsuffixed names are correct on
 * modern cores; the macro keeps 2.x cores working.
 */
#if defined(MBEDTLS_VERSION_NUMBER) && MBEDTLS_VERSION_NUMBER < 0x03000000
  #define AMBIENT_SHA256_STARTS(ctx, is224) mbedtls_sha256_starts_ret((ctx), (is224))
  #define AMBIENT_SHA256_UPDATE(ctx, in, len) mbedtls_sha256_update_ret((ctx), (in), (len))
  #define AMBIENT_SHA256_FINISH(ctx, out) mbedtls_sha256_finish_ret((ctx), (out))
#else
  #define AMBIENT_SHA256_STARTS(ctx, is224) mbedtls_sha256_starts((ctx), (is224))
  #define AMBIENT_SHA256_UPDATE(ctx, in, len) mbedtls_sha256_update((ctx), (in), (len))
  #define AMBIENT_SHA256_FINISH(ctx, out) mbedtls_sha256_finish((ctx), (out))
#endif

void sha256Bytes(const unsigned char *data, size_t length, unsigned char out[32]) {
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);
  AMBIENT_SHA256_STARTS(&ctx, 0);
  AMBIENT_SHA256_UPDATE(&ctx, data, length);
  AMBIENT_SHA256_FINISH(&ctx, out);
  mbedtls_sha256_free(&ctx);
}

String sha256Hex(const String &input) {
  unsigned char digest[32];
  sha256Bytes((const unsigned char *)input.c_str(), input.length(), digest);
  return toHex(digest, sizeof(digest));
}

/*
 * L67: PBKDF2-HMAC-SHA256 (RFC 8018), one 32-byte block. Written on the
 * SHA-256 calls above rather than mbedTLS's PKCS#5 module, which is not
 * guaranteed to be compiled into every core's mbedTLS.
 */
void pbkdf2Sha256(const String &password, const String &salt, uint32_t iterations, unsigned char out[32]) {
  unsigned char key[64];
  memset(key, 0, sizeof(key));
  if (password.length() > sizeof(key)) {
    sha256Bytes((const unsigned char *)password.c_str(), password.length(), key);
  } else {
    memcpy(key, password.c_str(), password.length());
  }
  unsigned char ipad[64];
  unsigned char opad[64];
  for (size_t i = 0; i < 64; i++) {
    ipad[i] = key[i] ^ 0x36;
    opad[i] = key[i] ^ 0x5c;
  }

  const unsigned char blockIndex[4] = {0, 0, 0, 1};
  unsigned char u[32];
  unsigned char t[32];
  mbedtls_sha256_context ctx;
  mbedtls_sha256_init(&ctx);

  // U1 = HMAC(password, salt || INT(1))
  AMBIENT_SHA256_STARTS(&ctx, 0);
  AMBIENT_SHA256_UPDATE(&ctx, ipad, sizeof(ipad));
  AMBIENT_SHA256_UPDATE(&ctx, (const unsigned char *)salt.c_str(), salt.length());
  AMBIENT_SHA256_UPDATE(&ctx, blockIndex, sizeof(blockIndex));
  AMBIENT_SHA256_FINISH(&ctx, u);
  AMBIENT_SHA256_STARTS(&ctx, 0);
  AMBIENT_SHA256_UPDATE(&ctx, opad, sizeof(opad));
  AMBIENT_SHA256_UPDATE(&ctx, u, sizeof(u));
  AMBIENT_SHA256_FINISH(&ctx, u);
  memcpy(t, u, sizeof(t));

  // U2..Uc = HMAC(password, U(i-1)); T = U1 ^ U2 ^ ... ^ Uc
  for (uint32_t i = 1; i < iterations; i++) {
    AMBIENT_SHA256_STARTS(&ctx, 0);
    AMBIENT_SHA256_UPDATE(&ctx, ipad, sizeof(ipad));
    AMBIENT_SHA256_UPDATE(&ctx, u, sizeof(u));
    AMBIENT_SHA256_FINISH(&ctx, u);
    AMBIENT_SHA256_STARTS(&ctx, 0);
    AMBIENT_SHA256_UPDATE(&ctx, opad, sizeof(opad));
    AMBIENT_SHA256_UPDATE(&ctx, u, sizeof(u));
    AMBIENT_SHA256_FINISH(&ctx, u);
    for (size_t k = 0; k < sizeof(t); k++) t[k] ^= u[k];
  }
  mbedtls_sha256_free(&ctx);

  memcpy(out, t, sizeof(t));
  memset(key, 0, sizeof(key));
  memset(ipad, 0, sizeof(ipad));
  memset(opad, 0, sizeof(opad));
}

String randomSalt() {
  char buf[17];
  for (int i = 0; i < 16; i += 4) {
    uint32_t r = esp_random();
    snprintf(&buf[i], 5, "%04x", (unsigned int)(r & 0xFFFF));
  }
  buf[16] = '\0';
  return String(buf);
}

/** Constant-time comparison so auth timing cannot leak the stored hash. */
bool secureEquals(const String &a, const String &b) {
  if (a.length() != b.length()) return false;
  uint8_t diff = 0;
  for (size_t i = 0; i < a.length(); i++) {
    diff |= (uint8_t)(a.charAt(i) ^ b.charAt(i));
  }
  return diff == 0;
}

bool secureEqualsBytes(const unsigned char *a, const unsigned char *b, size_t length) {
  uint8_t diff = 0;
  for (size_t i = 0; i < length; i++) diff |= (uint8_t)(a[i] ^ b[i]);
  return diff == 0;
}

void storeAdminPassword(const String &password) {
  unsigned char digest[32];
  adminPasswordSalt = randomSalt();
  pbkdf2Sha256(password, adminPasswordSalt, PBKDF2_ITERATIONS, digest);
  adminPasswordHash = toHex(digest, sizeof(digest));
  adminPasswordIterations = PBKDF2_ITERATIONS;
  usingDefaultPassword = (password == DEFAULT_ADMIN_PASSWORD);
  preferences.putString("pwSalt", adminPasswordSalt);
  preferences.putString("pwHash", adminPasswordHash);
  preferences.putUInt("pwIter", adminPasswordIterations);
  preferences.putBool("pwDefault", usingDefaultPassword);
  authCacheValid = false;
}

bool verifyAdminPassword(const String &candidate) {
  if (adminPasswordHash.length() == 0) return false;

  bool ok;
  if (adminPasswordIterations == 0) {
    ok = secureEquals(sha256Hex(adminPasswordSalt + candidate), adminPasswordHash);
  } else {
    unsigned char digest[32];
    pbkdf2Sha256(candidate, adminPasswordSalt, adminPasswordIterations, digest);
    ok = secureEquals(toHex(digest, sizeof(digest)), adminPasswordHash);
  }

  // L67: a hash from older firmware is replaced the first time its password is proven.
  if (ok && adminPasswordIterations != PBKDF2_ITERATIONS) {
    storeAdminPassword(candidate);
    Serial.println("[SECURITY] Upgraded the admin password hash to PBKDF2.");
  }
  return ok;
}

bool isDefaultPasswordActive() {
  return usingDefaultPassword;
}

/* -------------------------------------------------------------------- names */

/*
 * M18: the name rules. They must match sanitiseSensorName() in
 * src/lib/sensor-utils.ts exactly, so the TV predicts the name this device
 * will store:
 *
 *  1. Bytes that are not valid UTF-8 are dropped (a stray byte, or a letter cut
 *     in half by the setup portal's field). An unpaired \uD800-style escape
 *     arrives from the JSON reader as U+FFFD, as it does in the app.
 *  2. '"' and '\' are removed.
 *  3. Control characters U+0000-U+001F and U+007F are removed, except tab, line
 *     feed, vertical tab, form feed and carriage return, which count as spaces.
 *  4. Runs of whitespace (exactly JavaScript's \s set: isNameWhitespace())
 *     become one space; leading and trailing space is removed.
 *  5. The broadcast suffix is removed from the end, as often as it appears.
 *  6. The name is cut to SENSOR_NAME_MAX Unicode code points, never inside a
 *     character (FW-18), and a trailing space left by the cut is removed.
 *
 * The app used to count UTF-16 units and this firmware bytes, so a name with
 * accents or emoji was cut differently on each side.
 */

/** Decodes one UTF-8 character at s[index]. Returns its length, or 0 if the bytes there are not one valid character. */
size_t utf8DecodeAt(const char *s, size_t length, size_t index, uint32_t *codePoint) {
  uint8_t b0 = (uint8_t)s[index];
  if (b0 < 0x80) {
    *codePoint = b0;
    return 1;
  }
  size_t n;
  uint32_t value;
  uint32_t minimum;
  if ((b0 & 0xE0) == 0xC0) {
    n = 2;
    value = b0 & 0x1F;
    minimum = 0x80;
  } else if ((b0 & 0xF0) == 0xE0) {
    n = 3;
    value = b0 & 0x0F;
    minimum = 0x800;
  } else if ((b0 & 0xF8) == 0xF0) {
    n = 4;
    value = b0 & 0x07;
    minimum = 0x10000;
  } else {
    return 0;
  }
  if (index + n > length) return 0;
  for (size_t k = 1; k < n; k++) {
    uint8_t b = (uint8_t)s[index + k];
    if ((b & 0xC0) != 0x80) return 0;
    value = (value << 6) | (uint32_t)(b & 0x3F);
  }
  if (value < minimum || value > 0x10FFFF || (value >= 0xD800 && value <= 0xDFFF)) return 0;
  *codePoint = value;
  return n;
}

void appendUtf8(String &out, uint32_t codePoint) {
  char buf[4];
  unsigned int n;
  if (codePoint < 0x80) {
    buf[0] = (char)codePoint;
    n = 1;
  } else if (codePoint < 0x800) {
    buf[0] = (char)(0xC0 | (codePoint >> 6));
    buf[1] = (char)(0x80 | (codePoint & 0x3F));
    n = 2;
  } else if (codePoint < 0x10000) {
    buf[0] = (char)(0xE0 | (codePoint >> 12));
    buf[1] = (char)(0x80 | ((codePoint >> 6) & 0x3F));
    buf[2] = (char)(0x80 | (codePoint & 0x3F));
    n = 3;
  } else {
    buf[0] = (char)(0xF0 | (codePoint >> 18));
    buf[1] = (char)(0x80 | ((codePoint >> 12) & 0x3F));
    buf[2] = (char)(0x80 | ((codePoint >> 6) & 0x3F));
    buf[3] = (char)(0x80 | (codePoint & 0x3F));
    n = 4;
  }
  out.concat(buf, n);
}

/** JavaScript's \s: the set NAME_WHITESPACE_RUN in sensor-utils.ts lists. */
bool isNameWhitespace(uint32_t codePoint) {
  return (codePoint >= 0x09 && codePoint <= 0x0D) || codePoint == 0x20 || codePoint == 0xA0 ||
         codePoint == 0x1680 || (codePoint >= 0x2000 && codePoint <= 0x200A) || codePoint == 0x2028 ||
         codePoint == 0x2029 || codePoint == 0x202F || codePoint == 0x205F || codePoint == 0x3000 ||
         codePoint == 0xFEFF;
}

bool isDroppedNameCodePoint(uint32_t codePoint) {
  if (codePoint == '"' || codePoint == '\\' || codePoint == 0x7F) return true;
  return codePoint < 0x20 && !(codePoint >= 0x09 && codePoint <= 0x0D);
}

/*
 * Removes the broadcast suffix, as often as it appears.
 *
 * FW-11: firmware before phase6 re-formatted its stored name on every boot,
 * cutting it to 24 bytes *including* the old suffix and appending a fresh one,
 * so "Living Room" came back from a power cut as "Living Room - ambient tv -
 * ambient tv sensor". With repairLegacyDamage, that signature (exactly 24
 * bytes ending in a cut-off start of the suffix) is cut back off.
 *
 * L24: the repair used to run on every boot and every rename, so a real
 * 24-character name ending in " - a" or " - am" lost its ending. It now runs
 * once, on the name stored by older firmware (see setup()), and never again.
 *
 * Mirrors stripSensorNameSuffix() in src/lib/sensor-utils.ts.
 */
String stripBroadcastSuffix(const String &name, bool repairLegacyDamage) {
  const String suffix = SENSOR_NAME_SUFFIX;
  String base = name;
  while (base.endsWith(suffix)) base = base.substring(0, base.length() - suffix.length());

  if (repairLegacyDamage && base.length() == SENSOR_NAME_MAX) {
    for (size_t cut = suffix.length() - 1; cut >= 3; cut--) {
      if (base.endsWith(suffix.substring(0, cut))) {
        base = base.substring(0, base.length() - cut);
        break;
      }
    }
  }
  return base;
}

/** Steps 1-6 above. Returns the bare room name, possibly empty. */
String sanitiseBareName(const String &raw) {
  const char *s = raw.c_str();
  const size_t length = raw.length();
  String collapsed;
  collapsed.reserve(length);
  bool pendingSpace = false;

  for (size_t i = 0; i < length;) {
    uint32_t codePoint = 0;
    size_t n = utf8DecodeAt(s, length, i, &codePoint);
    if (n == 0) {
      i++;
      continue;
    }
    size_t start = i;
    i += n;
    if (isDroppedNameCodePoint(codePoint)) continue;
    if (isNameWhitespace(codePoint)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && collapsed.length() > 0) collapsed += ' ';
    pendingSpace = false;
    collapsed.concat(s + start, (unsigned int)n);
  }

  String bare = stripBroadcastSuffix(collapsed, false);

  // `bare` is valid UTF-8 here, so counting the bytes that start a character counts characters.
  size_t characters = 0;
  for (size_t i = 0; i < bare.length(); i++) {
    if (((uint8_t)bare.charAt(i) & 0xC0) == 0x80) continue;
    if (characters == SENSOR_NAME_MAX) {
      bare = bare.substring(0, i);
      break;
    }
    characters++;
  }
  if (bare.endsWith(" ")) bare = bare.substring(0, bare.length() - 1);
  return bare;
}

String buildBroadcastName(const String &raw) {
  String bare = sanitiseBareName(raw);
  if (bare.length() == 0) bare = "New Sensor";
  return bare + SENSOR_NAME_SUFFIX;
}

/* --------------------------------------------------------------------- JSON */

/*
 * L64: a small, strict reader for the flat JSON objects this device accepts.
 * It walks the object properly, so a key is only matched where a key can be
 * (never inside a value), and decodes every escape JSON has, including
 * \uXXXX surrogate pairs. An unpaired surrogate becomes U+FFFD.
 */

void jsonSkipWhitespace(JsonCursor &c) {
  while (c.p < c.end && (*c.p == ' ' || *c.p == '\t' || *c.p == '\n' || *c.p == '\r')) c.p++;
}

bool jsonReadHex4(JsonCursor &c, uint32_t *value) {
  if (c.end - c.p < 4) return false;
  uint32_t v = 0;
  for (int k = 0; k < 4; k++) {
    char h = c.p[k];
    v <<= 4;
    if (h >= '0' && h <= '9') {
      v |= (uint32_t)(h - '0');
    } else if (h >= 'a' && h <= 'f') {
      v |= (uint32_t)(h - 'a' + 10);
    } else if (h >= 'A' && h <= 'F') {
      v |= (uint32_t)(h - 'A' + 10);
    } else {
      return false;
    }
  }
  c.p += 4;
  *value = v;
  return true;
}

/** Reads one JSON string at the cursor into *out (or skips it when out is null). */
bool jsonReadString(JsonCursor &c, String *out) {
  if (c.p >= c.end || *c.p != '"') return false;
  c.p++;
  while (c.p < c.end) {
    uint8_t ch = (uint8_t)*c.p++;
    if (ch == '"') return true;
    if (ch < 0x20) return false;  // raw control characters are not valid JSON
    if (ch != '\\') {
      if (out) *out += (char)ch;
      continue;
    }
    if (c.p >= c.end) return false;
    char escape = *c.p++;
    uint32_t codePoint;
    switch (escape) {
      case '"': codePoint = '"'; break;
      case '\\': codePoint = '\\'; break;
      case '/': codePoint = '/'; break;
      case 'b': codePoint = 0x08; break;
      case 'f': codePoint = 0x0C; break;
      case 'n': codePoint = 0x0A; break;
      case 'r': codePoint = 0x0D; break;
      case 't': codePoint = 0x09; break;
      case 'u': {
        if (!jsonReadHex4(c, &codePoint)) return false;
        if (codePoint >= 0xD800 && codePoint <= 0xDBFF) {
          JsonCursor peek = c;
          uint32_t low = 0;
          if (peek.end - peek.p >= 6 && peek.p[0] == '\\' && peek.p[1] == 'u') {
            peek.p += 2;
            if (jsonReadHex4(peek, &low) && low >= 0xDC00 && low <= 0xDFFF) {
              codePoint = 0x10000 + ((codePoint - 0xD800) << 10) + (low - 0xDC00);
              c.p = peek.p;
            } else {
              codePoint = 0xFFFD;
            }
          } else {
            codePoint = 0xFFFD;
          }
        } else if (codePoint >= 0xDC00 && codePoint <= 0xDFFF) {
          codePoint = 0xFFFD;
        }
        break;
      }
      default:
        return false;
    }
    if (out) appendUtf8(*out, codePoint);
  }
  return false;
}

/** Skips any JSON value. Nesting is allowed but bounded, and never kept. */
bool jsonSkipValue(JsonCursor &c, int depth) {
  jsonSkipWhitespace(c);
  if (c.p >= c.end) return false;
  char first = *c.p;
  if (first == '"') return jsonReadString(c, nullptr);

  if (first == '{' || first == '[') {
    if (depth >= 8) return false;
    const char close = (first == '{') ? '}' : ']';
    c.p++;
    jsonSkipWhitespace(c);
    if (c.p < c.end && *c.p == close) {
      c.p++;
      return true;
    }
    while (true) {
      if (first == '{') {
        jsonSkipWhitespace(c);
        if (!jsonReadString(c, nullptr)) return false;
        jsonSkipWhitespace(c);
        if (c.p >= c.end || *c.p != ':') return false;
        c.p++;
      }
      if (!jsonSkipValue(c, depth + 1)) return false;
      jsonSkipWhitespace(c);
      if (c.p >= c.end) return false;
      if (*c.p == ',') {
        c.p++;
        continue;
      }
      if (*c.p == close) {
        c.p++;
        return true;
      }
      return false;
    }
  }

  // true, false, null or a number
  const char *start = c.p;
  while (c.p < c.end && ((*c.p >= '0' && *c.p <= '9') || (*c.p >= 'a' && *c.p <= 'z') ||
                         (*c.p >= 'A' && *c.p <= 'Z') || *c.p == '-' || *c.p == '+' || *c.p == '.')) {
    c.p++;
  }
  size_t n = (size_t)(c.p - start);
  if (n == 0) return false;
  if ((n == 4 && strncmp(start, "true", 4) == 0) || (n == 5 && strncmp(start, "false", 5) == 0) ||
      (n == 4 && strncmp(start, "null", 4) == 0)) {
    return true;
  }
  return first == '-' || (first >= '0' && first <= '9');
}

/*
 * Parses `body` as one JSON object and finds the string member `key`. With a
 * null key it only checks that the body is a JSON object. A key given twice,
 * or given with a value that is not a string, makes the body invalid.
 */
JsonFieldResult jsonFindStringField(const char *body, size_t length, const char *key, String *out) {
  JsonCursor c = { body, body + length };
  bool found = false;
  jsonSkipWhitespace(c);
  if (c.p >= c.end || *c.p != '{') return JSON_INVALID;
  c.p++;
  jsonSkipWhitespace(c);
  if (c.p < c.end && *c.p == '}') {
    c.p++;
  } else {
    while (true) {
      jsonSkipWhitespace(c);
      String member;
      if (!jsonReadString(c, &member)) return JSON_INVALID;
      jsonSkipWhitespace(c);
      if (c.p >= c.end || *c.p != ':') return JSON_INVALID;
      c.p++;
      jsonSkipWhitespace(c);
      if (key != nullptr && member == key) {
        if (found) return JSON_INVALID;
        String value;
        if (!jsonReadString(c, &value)) return JSON_INVALID;
        if (out) *out = value;
        found = true;
      } else if (!jsonSkipValue(c, 1)) {
        return JSON_INVALID;
      }
      jsonSkipWhitespace(c);
      if (c.p >= c.end) return JSON_INVALID;
      if (*c.p == ',') {
        c.p++;
        continue;
      }
      if (*c.p == '}') {
        c.p++;
        break;
      }
      return JSON_INVALID;
    }
  }
  jsonSkipWhitespace(c);
  if (c.p != c.end) return JSON_INVALID;
  return found ? JSON_FIELD_FOUND : JSON_FIELD_MISSING;
}

/*
 * E11: replies are written into a fixed buffer instead of being assembled
 * from heap Strings on every 1 Hz poll.
 *
 * FW-06: every string is escaped, control characters included, so a stored
 * value can never make /api/status invalid JSON.
 */
void jsonOutInit(JsonOut &o, char *buf, size_t cap) {
  o.buf = buf;
  o.cap = cap;
  o.len = 0;
  o.overflow = false;
  if (cap > 0) buf[0] = '\0';
}

void jsonOutBytes(JsonOut &o, const char *s, size_t n) {
  if (o.overflow || o.len + n >= o.cap) {
    o.overflow = true;
    return;
  }
  memcpy(o.buf + o.len, s, n);
  o.len += n;
  o.buf[o.len] = '\0';
}

void jsonOutRaw(JsonOut &o, const char *s) {
  jsonOutBytes(o, s, strlen(s));
}

void jsonOutString(JsonOut &o, const char *s, size_t n) {
  jsonOutBytes(o, "\"", 1);
  for (size_t i = 0; i < n; i++) {
    uint8_t c = (uint8_t)s[i];
    if (c == '"') {
      jsonOutBytes(o, "\\\"", 2);
    } else if (c == '\\') {
      jsonOutBytes(o, "\\\\", 2);
    } else if (c == '\n') {
      jsonOutBytes(o, "\\n", 2);
    } else if (c == '\r') {
      jsonOutBytes(o, "\\r", 2);
    } else if (c == '\t') {
      jsonOutBytes(o, "\\t", 2);
    } else if (c < 0x20 || c == 0x7F) {
      char escaped[7];
      snprintf(escaped, sizeof(escaped), "\\u%04x", (unsigned int)c);
      jsonOutBytes(o, escaped, 6);
    } else {
      jsonOutBytes(o, s + i, 1);
    }
  }
  jsonOutBytes(o, "\"", 1);
}

void jsonOutf(JsonOut &o, const char *fmt, ...) {
  if (o.overflow) return;
  va_list args;
  va_start(args, fmt);
  int n = vsnprintf(o.buf + o.len, o.cap - o.len, fmt, args);
  va_end(args);
  if (n < 0 || (size_t)n >= o.cap - o.len) {
    o.overflow = true;
    o.buf[o.len] = '\0';
    return;
  }
  o.len += (size_t)n;
}

/** Accepts only the character set our TV client can generate for a tvId. */
bool isSafeIdentifier(const String &value) {
  if (value.length() == 0 || value.length() > 64) return false;
  for (size_t i = 0; i < value.length(); i++) {
    char c = value.charAt(i);
    bool ok = (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') || c == '-' || c == '_';
    if (!ok) return false;
  }
  return true;
}

/* --------------------------------------------------------------------- CORS */

/*
 * FW-01: server.header("Origin") always returned an EMPTY STRING, because the
 * ESP32 WebServer only parses a small default set of request headers unless
 * collectHeaders() is called first. The original never called it.
 *
 * The knock-on effects were severe and non-obvious:
 *   - The same-origin test below could never pass, so no CORS header was ever
 *     emitted and every browser fetch from the TV was blocked.
 *   - handleOtaUpdate() read X-Firmware-Version and X-Firmware-SHA256 the same
 *     way, so OTA ALWAYS failed with "invalid or unchanged firmware version"
 *     no matter what the client sent.
 *
 * setup() now calls collectHeaders() for exactly the headers we read.
 *
 * The app itself no longer depends on CORS at all — it uses native HTTP via
 * CapacitorHttp — but the admin UI and any browser client still do.
 */
void sendCors() {
  String origin = server.header("Origin");
  if (origin.length() > 0) {
    /*
     * FW-15: this used to test `origin.indexOf(localIp) >= 0`, a substring
     * match, so a website at http://192.168.1.50.example.com was treated as
     * the sensor itself. Origins are now compared exactly.
     */
    String localIp = WiFi.localIP().toString();
    bool sameHostOrigin =
      origin == "http://" + localIp ||
      (hostName.length() > 0 &&
       (origin == "http://" + hostName || origin == "http://" + hostName + ".local"));
    if (sameHostOrigin) {
      server.sendHeader("Access-Control-Allow-Origin", origin);
      server.sendHeader("Vary", "Origin");
    }
  }
  server.sendHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  server.sendHeader("Access-Control-Allow-Headers",
                    "Content-Type,X-Firmware-Version,X-Firmware-SHA256,Authorization");
}

void handleOptions() {
  sendCors();
  server.send(204);
}

/* --------------------------------------------------------------------- auth */

/** L61: the requesting device, for the per-client lockout. */
uint32_t requestClientAddress() {
  IPAddress ip = server.client().remoteIP();
  return ((uint32_t)ip[0] << 24) | ((uint32_t)ip[1] << 16) | ((uint32_t)ip[2] << 8) | (uint32_t)ip[3];
}

/*
 * L61: there used to be one failure counter for everyone, so any device on the
 * network could keep the owner locked out by sending wrong passwords. Each
 * client address now has its own counter. The table is small and fixed; when
 * it is full the client seen least recently is forgotten, preferring one that
 * is not currently locked out.
 */
AuthClient *findAuthClient(uint32_t address, bool create) {
  unsigned long now = millis();
  for (size_t i = 0; i < AUTH_CLIENT_SLOTS; i++) {
    if (authClients[i].used && authClients[i].address == address) {
      authClients[i].lastSeenMs = now;
      return &authClients[i];
    }
  }
  if (!create) return nullptr;

  AuthClient *slot = nullptr;
  for (size_t i = 0; i < AUTH_CLIENT_SLOTS && slot == nullptr; i++) {
    if (!authClients[i].used) slot = &authClients[i];
  }
  for (int pass = 0; pass < 2 && slot == nullptr; pass++) {
    unsigned long oldestAge = 0;
    for (size_t i = 0; i < AUTH_CLIENT_SLOTS; i++) {
      AuthClient &candidate = authClients[i];
      bool lockActive = candidate.locked && now - candidate.lockStartMs < AUTH_LOCK_MS;
      if (pass == 0 && lockActive) continue;
      unsigned long age = now - candidate.lastSeenMs;
      if (slot == nullptr || age > oldestAge) {
        slot = &candidate;
        oldestAge = age;
      }
    }
  }

  slot->used = true;
  slot->address = address;
  slot->failures = 0;
  slot->locked = false;
  slot->lockStartMs = 0;
  slot->lastSeenMs = now;
  return slot;
}

/*
 * FW-07: authentication is performed manually rather than via
 * server.authenticate(), because that helper requires the plaintext password to
 * be held in RAM and stored in NVS. We keep only a salted, stretched hash.
 *
 * FW-12: a lockout stores its start time, never an absolute deadline: millis()
 * wraps every 49.7 days and only elapsed time (`now - start`) survives that.
 *
 * Checks the request's credentials without responding or counting a failure,
 * so the OTA upload and the JSON body reader can call it before keeping
 * anything (FW-10, L63).
 */
AuthResult checkAdminCredentials() {
  AuthClient *client = findAuthClient(requestClientAddress(), false);
  if (client != nullptr && client->locked) {
    if (millis() - client->lockStartMs < AUTH_LOCK_MS) return AUTH_LOCKED;
    client->locked = false;
    client->failures = 0;
  }

  String header = server.header("Authorization");
  if (header.length() == 0) return AUTH_MISSING;
  if (!header.startsWith("Basic ")) return AUTH_BAD;

  String encoded = header.substring(6);
  encoded.trim();
  // L66: the decode buffer is sized for the longest value accepted here, not a fixed 128 bytes.
  if (encoded.length() == 0 || encoded.length() > AUTH_B64_MAX) return AUTH_BAD;

  // These exact credentials already passed since the password last changed: skip the slow hash.
  unsigned char headerDigest[32];
  sha256Bytes((const unsigned char *)encoded.c_str(), encoded.length(), headerDigest);
  if (authCacheValid && secureEqualsBytes(headerDigest, authCacheDigest, sizeof(headerDigest))) {
    return AUTH_OK;
  }

  size_t decodedLength = 0;
  int rc = mbedtls_base64_decode(authDecodeBuffer, sizeof(authDecodeBuffer) - 1, &decodedLength,
                                 (const unsigned char *)encoded.c_str(), encoded.length());
  if (rc != 0 || decodedLength == 0) return AUTH_BAD;

  size_t colon = 0;
  while (colon < decodedLength && authDecodeBuffer[colon] != ':') colon++;
  if (colon == 0 || colon >= decodedLength) {
    memset(authDecodeBuffer, 0, sizeof(authDecodeBuffer));
    return AUTH_BAD;
  }

  bool userOk = colon == strlen(ADMIN_USER) && memcmp(authDecodeBuffer, ADMIN_USER, colon) == 0;
  String password((const char *)authDecodeBuffer + colon + 1, (unsigned int)(decodedLength - colon - 1));
  memset(authDecodeBuffer, 0, sizeof(authDecodeBuffer));
  if (!userOk || !verifyAdminPassword(password)) return AUTH_BAD;

  memcpy(authCacheDigest, headerDigest, sizeof(authCacheDigest));
  authCacheValid = true;
  return AUTH_OK;
}

/** Checks credentials, counts failures, and sends the refusal itself. */
bool requireAdminAuth() {
  AuthResult result = checkAdminCredentials();

  if (result == AUTH_LOCKED) {
    sendCors();
    server.send(429, "application/json",
                "{\"ok\":false,\"error\":\"too many attempts, try again shortly\"}");
    return false;
  }

  if (result == AUTH_BAD || result == AUTH_MISSING) {
    /*
     * FW-16: a request with no password at all does not count as a wrong
     * guess. Every browser sends one of those before it shows its sign-in
     * box, and the TV sends one whenever no password has been saved yet.
     */
    if (result == AUTH_BAD) {
      AuthClient *client = findAuthClient(requestClientAddress(), true);
      client->failures++;
      if (client->failures >= AUTH_MAX_FAILURES) {
        client->locked = true;
        client->lockStartMs = millis();
        client->failures = 0;
      }
    }
    sendCors();
    server.sendHeader("WWW-Authenticate", "Basic realm=\"Ambient Sensor\"");
    server.send(401, "application/json", "{\"ok\":false,\"error\":\"authentication required\"}");
    return false;
  }

  AuthClient *client = findAuthClient(requestClientAddress(), false);
  if (client != nullptr) client->failures = 0;
  return true;
}

bool requirePasswordRotationForSensitiveWrite() {
  if (!isDefaultPasswordActive()) return true;
  sendCors();
  server.send(428, "application/json",
              "{\"ok\":false,\"error\":\"change default admin password first\"}");
  return false;
}

/* ------------------------------------------------------- JSON write requests */

/*
 * M31: a browser sends a page's form or text/plain POST to another site
 * without asking first, with the owner's saved Basic credentials attached, so
 * any website could change the password or factory-reset the sensor. Every
 * write now needs `Content-Type: application/json`, which a browser will only
 * send cross-site after a CORS preflight, and the preflight is only answered
 * for the sensor's own origin.
 */
bool requestIsJson() {
  String type = server.header("Content-Type");
  int semicolon = type.indexOf(';');
  if (semicolon >= 0) type = type.substring(0, semicolon);
  type.trim();
  type.toLowerCase();
  return type == "application/json";
}

void refuseJson(int code, const char *body) {
  sendCors();
  server.send(code, "application/json", body);
}

/*
 * L63: the server hands a JSON write's body to this callback in chunks. Nothing
 * is kept unless the request carries valid credentials, and never more than
 * MAX_JSON_BODY bytes; the rest is read past without being stored.
 *
 * Only a request the server is streaming has a JSON content type here (a
 * multipart one goes to the upload path instead), so raw() is only read then.
 */
void handleJsonBodyStream() {
#if AMBIENT_STREAM_JSON_BODY
  if (!requestIsJson()) return;
  HTTPRaw &raw = server.raw();
  if (raw.status == RAW_START) {
    jsonBodyLength = 0;
    jsonBody[0] = '\0';
    jsonBodyStreamed = true;
    jsonBodyTooLarge = server.clientContentLength() > (int)MAX_JSON_BODY;
    jsonBodyAuthorised = checkAdminCredentials() == AUTH_OK;
    return;
  }
  if (raw.status == RAW_WRITE) {
    if (!jsonBodyAuthorised || jsonBodyTooLarge) return;
    if (raw.currentSize > MAX_JSON_BODY - jsonBodyLength) {
      jsonBodyTooLarge = true;
      return;
    }
    memcpy(jsonBody + jsonBodyLength, raw.buf, raw.currentSize);
    jsonBodyLength += raw.currentSize;
    jsonBody[jsonBodyLength] = '\0';
  }
#endif
}

void onJsonPost(const char *path, WebServer::THandlerFunction handler) {
#if AMBIENT_STREAM_JSON_BODY
  server.on(path, HTTP_POST, handler, handleJsonBodyStream);
#else
  server.on(path, HTTP_POST, handler);
#endif
}

/*
 * The common gate for every JSON write, in this order: JSON content type
 * (415), credentials (401 / 429), factory password changed where required
 * (428), body size (413). On success the body is in jsonBody, CORS headers
 * have been sent, and the handler replies with server.send().
 */
bool beginJsonWrite(bool needsRotatedPassword) {
  bool streamed = jsonBodyStreamed;
  jsonBodyStreamed = false;

  if (!requestIsJson()) {
    refuseJson(415, "{\"ok\":false,\"error\":\"Content-Type must be application/json\"}");
    return false;
  }
  if (!requireAdminAuth()) return false;
  if (needsRotatedPassword && !requirePasswordRotationForSensitiveWrite()) return false;

#if AMBIENT_STREAM_JSON_BODY
  if (!streamed || (!jsonBodyAuthorised && !jsonBodyTooLarge)) {
    refuseJson(400, "{\"ok\":false,\"error\":\"request body was not received\"}");
    return false;
  }
#else
  (void)streamed;
  jsonBodyLength = 0;
  jsonBody[0] = '\0';
  jsonBodyTooLarge = false;
  if (server.hasArg("plain")) {
    String plain = server.arg("plain");
    if (plain.length() > MAX_JSON_BODY) {
      jsonBodyTooLarge = true;
    } else {
      memcpy(jsonBody, plain.c_str(), plain.length());
      jsonBodyLength = plain.length();
      jsonBody[jsonBodyLength] = '\0';
    }
  }
#endif

  if (jsonBodyTooLarge) {
    refuseJson(413, "{\"ok\":false,\"error\":\"request body too large\"}");
    return false;
  }
  sendCors();
  return true;
}

/** For writes that take no fields: an empty body or any JSON object is accepted. */
bool bodyIsEmptyOrJsonObject() {
  JsonCursor c = { jsonBody, jsonBody + jsonBodyLength };
  jsonSkipWhitespace(c);
  if (c.p == c.end) return true;
  return jsonFindStringField(jsonBody, jsonBodyLength, nullptr, nullptr) != JSON_INVALID;
}

/* ------------------------------------------------------------------ payload */

/** True once the colour sensor has answered and produced a reading. */
bool sensorReadingValid() {
  return tcsPresent && haveFirstSample;
}

/*
 * The /api/status document. Returns its length, or 0 if it did not fit.
 *
 * L62: this endpoint needs no password, so it no longer shows which TV the
 * sensor is paired to: only whether it is paired at all, and, when the
 * request names a TV (?tvId=...), whether it is that one. `id` stays the
 * Wi-Fi MAC address because the app keys every saved sensor on it, and the
 * same address is already the hostname and in every Wi-Fi frame the sensor
 * sends.
 *
 * M28: `sensorOk` is false while the colour sensor is missing or has not
 * produced a reading yet. lux and temp are then 0 and mean "no reading", not
 * a dark room.
 *
 * L68: uptime comes from the 64-bit microsecond timer, which does not wrap
 * after 49.7 days as millis() does.
 */
size_t buildStatusJson(char *buf, size_t cap, bool pairedToRequester) {
  const bool ok = sensorReadingValid();
  const unsigned long uptimeSeconds = (unsigned long)(esp_timer_get_time() / 1000000LL);
  JsonOut o;
  jsonOutInit(o, buf, cap);
  jsonOutRaw(o, "{\"id\":");
  jsonOutString(o, macAddress.c_str(), macAddress.length());
  jsonOutRaw(o, ",\"name\":");
  jsonOutString(o, roomName.c_str(), roomName.length());
  jsonOutf(o, ",\"lux\":%u,\"temp\":%u,\"motion\":%s,\"sensorOk\":%s",
           (unsigned int)(ok ? currentLux : 0), (unsigned int)(ok ? currentTemp : 0),
           isMotion ? "true" : "false", ok ? "true" : "false");
  jsonOutRaw(o, ",\"hostname\":");
  jsonOutString(o, hostName.c_str(), hostName.length());
  jsonOutf(o, ",\"paired\":%s,\"pairedToThisTv\":%s", pairedTvId.length() > 0 ? "true" : "false",
           pairedToRequester ? "true" : "false");
  jsonOutRaw(o, ",\"firmwareVersion\":");
  jsonOutString(o, FIRMWARE_VERSION, strlen(FIRMWARE_VERSION));
  jsonOutRaw(o, ",\"authRequired\":true,\"adminUser\":");
  jsonOutString(o, ADMIN_USER, strlen(ADMIN_USER));
  jsonOutRaw(o, ",\"adminUiPath\":\"/ui\",\"setupPortalSsid\":");
  jsonOutString(o, SETUP_PORTAL_SSID, strlen(SETUP_PORTAL_SSID));
  jsonOutf(o, ",\"passwordMinLength\":%u,\"passwordMaxLength\":%u,\"uptimeSeconds\":%lu,\"passwordNeedsChange\":%s}",
           (unsigned int)MIN_ADMIN_PASSWORD_LENGTH, (unsigned int)MAX_ADMIN_PASSWORD_LENGTH, uptimeSeconds,
           isDefaultPasswordActive() ? "true" : "false");
  return o.overflow ? 0 : o.len;
}

/*
 * E11: the admin page is one constant string in flash, sent as it is. It used
 * to be rebuilt as about 8 KB of heap Strings on every page load. Values that
 * vary (the setup network's name, the password length) come from /api/status.
 */
static const char ADMIN_PAGE_HTML[] PROGMEM =
  "<!doctype html><html><head><meta charset='utf-8'>\n"
  "<meta name='viewport' content='width=device-width,initial-scale=1'>\n"
  "<title>Ambient Sensor Admin</title><style>\n"
  "body{background:radial-gradient(1200px 700px at 20% -10%,#303727 0%,#0d0f0b 45%,#080906 100%);color:#eae6da;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;padding:24px;line-height:1.45}\n"
  ".card{max-width:760px;margin:0 auto;background:linear-gradient(180deg,rgba(33,37,28,.95),rgba(20,23,16,.95));border:1px solid rgba(255,255,255,.12);border-radius:16px;padding:24px;box-shadow:0 18px 60px rgba(0,0,0,.55)}\n"
  "h1{font-size:20px;letter-spacing:.16em;text-transform:uppercase;color:#d4cda4;margin:0 0 8px}\n"
  ".muted{opacity:.74;font-size:13px;margin-bottom:16px}\n"
  ".row{display:grid;grid-template-columns:185px 1fr;align-items:center;gap:14px;padding:9px 0;border-bottom:1px solid rgba(255,255,255,.07)}\n"
  ".k{opacity:.75;text-transform:uppercase;font-size:11px;letter-spacing:.12em}\n"
  ".v{font-family:monospace;font-size:14px;text-align:right;word-break:break-all;justify-self:end;max-width:100%}\n"
  ".actions{margin-top:12px;display:grid;grid-template-columns:1fr 1fr;gap:10px}\n"
  ".btn{background:rgba(212,205,164,.12);border:1px solid #d4cda4;color:#d4cda4;padding:11px 12px;border-radius:10px;cursor:pointer;text-transform:uppercase;font-size:11px;letter-spacing:.12em}\n"
  ".btn:hover{background:rgba(212,205,164,.2);color:#fff}\n"
  ".ok{color:#a3b18a;font-size:12px;margin-top:10px;min-height:18px}.err{color:#e58b8b}\n"
  "input{width:100%;box-sizing:border-box;margin-top:8px;background:rgba(0,0,0,.35);color:#eae6da;border:1px solid rgba(255,255,255,.18);padding:11px;border-radius:10px}\n"
  "a{color:#a3b18a}</style></head><body><div class='card'>\n"
  "<h1>Ambient Sensor</h1>\n"
  "<div class='muted'>Local network admin. This device speaks plaintext HTTP; do not expose it to the internet.</div>\n"
  "<div class='muted' style='background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.12);padding:10px;border-radius:8px;margin-bottom:12px'>\n"
  "Admin UI at <b>/ui</b>, JSON at <b>/api/status</b>. If unreachable, rejoin the setup network <b id='ssid'>Ambient Setup</b>. Its Wi-Fi key is printed on the sensor's serial console at every boot, and shown here under Setup Wi-Fi Key once you are signed in. The default login is <b>admin / changeme</b> and must be changed before pairing, OTA or factory reset will work.\n"
  "</div>\n"
  "<div class='row'><div class='k'>Sensor Name</div><div class='v' id='name'>-</div></div>\n"
  "<div class='row'><div class='k'>Sensor ID</div><div class='v' id='id'>-</div></div>\n"
  "<div class='row'><div class='k'>Hostname</div><div class='v' id='host'>-</div></div>\n"
  "<div class='row'><div class='k'>Paired</div><div class='v' id='paired'>-</div></div>\n"
  "<div class='row'><div class='k'>Firmware</div><div class='v' id='fw'>-</div></div>\n"
  "<div class='row'><div class='k'>Uptime</div><div class='v' id='uptime'>-</div></div>\n"
  "<div class='row'><div class='k'>Admin Password</div><div class='v' id='pwstate'>-</div></div>\n"
  "<div class='row'><div class='k'>Lux / Temp / Motion</div><div class='v' id='telemetry'>-</div></div>\n"
  "<div style='margin-top:14px'><div class='k'>Change Admin Password</div>\n"
  "<input id='passwordInput' type='password' maxlength='128' placeholder='New password, then press Enter'/></div>\n"
  "<div style='margin-top:14px'><div class='k'>Rename Sensor</div>\n"
  "<input id='renameInput' maxlength='24' placeholder='Living Room'/></div>\n"
  "<div class='actions'><button class='btn' id='renameBtn'>Save Name</button>\n"
  "<button class='btn' id='refreshBtn'>Refresh</button></div>\n"
  "<div class='actions'><button class='btn' id='unpairBtn'>Unpair TV</button>\n"
  "<button class='btn' id='resetBtn'>Factory Reset</button></div>\n"
  "<div style='margin-top:14px'><div class='k'>Firmware OTA (.bin)</div>\n"
  "<input id='otaFile' type='file' accept='.bin,application/octet-stream'/></div>\n"
  "<div class='actions'><button class='btn' id='otaBtn'>Upload Firmware</button>\n"
  "<button class='btn' id='otaInfoBtn'>OTA Notes</button></div>\n"
  "<div class='actions'><button class='btn' id='setupKeyBtn'>Setup Wi-Fi Key</button></div>\n"
  "<div id='msg' class='ok'></div>\n"
  "<div class='muted' style='margin-top:8px'>JSON: <a href='/api/status'>/api/status</a></div>\n"
  "</div><script>\n"
  "const $=id=>document.getElementById(id);\n"
  "let timer=null,delay=5000,minLen=10,currentFw='',statusNote=false;\n"
  "const msg=(t,e=false)=>{$('msg').textContent=t;$('msg').className=e?'ok err':'ok';statusNote=false;};\n"
  "const post=(path,body)=>fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body||{})});\n"
  "function schedule(){clearTimeout(timer);timer=null;if(document.visibilityState==='visible')timer=setTimeout(load,delay);}\n"
  "async function load(){\n"
  "try{const r=await fetch('/api/status',{cache:'no-store'});if(!r.ok)throw new Error(String(r.status));const d=await r.json();\n"
  "$('name').textContent=d.name||'-';$('id').textContent=d.id||'-';$('host').textContent=d.hostname||'-';\n"
  "$('paired').textContent=d.paired?'Yes':'No';currentFw=d.firmwareVersion||'';$('fw').textContent=currentFw||'-';\n"
  "$('uptime').textContent=(typeof d.uptimeSeconds==='number'?d.uptimeSeconds:0)+'s';\n"
  "$('pwstate').textContent=d.passwordNeedsChange?'Change Required':'Set';\n"
  "const motion=d.motion?'motion':'no motion';\n"
  "$('telemetry').textContent=d.sensorOk===false?'colour sensor not detected / '+motion:d.lux+' lx / '+d.temp+' K / '+motion;\n"
  "if(d.setupPortalSsid)$('ssid').textContent=d.setupPortalSsid;\n"
  "if(typeof d.passwordMinLength==='number')minLen=d.passwordMinLength;\n"
  "if(statusNote)msg('');delay=5000;}\n"
  "catch(e){msg('Unable to fetch status. Check local network access.',true);statusNote=true;delay=Math.min(delay*2,60000);}\n"
  "schedule();}\n"
  "document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'){delay=5000;load();}else{clearTimeout(timer);timer=null;}});\n"
  "$('refreshBtn').addEventListener('click',()=>{delay=5000;load();});\n"
  "$('renameBtn').addEventListener('click',async()=>{const name=$('renameInput').value.trim();\n"
  "if(!name){msg('Enter a name before saving.',true);return;}\n"
  "try{const r=await post('/api/name',{name});\n"
  "if(!r.ok){msg('Rename failed ('+r.status+').',true);return;}msg('Name updated.');$('renameInput').value='';load();}\n"
  "catch(e){msg('Rename failed: device unreachable.',true);}});\n"
  "$('passwordInput').addEventListener('keydown',async(e)=>{if(e.key!=='Enter')return;\n"
  "const password=$('passwordInput').value.trim();\n"
  "if(password.length<minLen){msg('Password must be at least '+minLen+' characters.',true);return;}\n"
  "try{const r=await post('/api/admin-password',{password});\n"
  "if(!r.ok){msg('Password update failed ('+r.status+').',true);return;}\n"
  "msg('Admin password updated. You will be asked to sign in again.');$('passwordInput').value='';load();}\n"
  "catch(e2){msg('Password update failed: device unreachable.',true);}});\n"
  "$('unpairBtn').addEventListener('click',async()=>{if(!confirm('Unpair this sensor from its current TV?'))return;\n"
  "try{const r=await post('/api/unpair');if(!r.ok){msg('Unpair failed ('+r.status+').',true);return;}\n"
  "msg('Sensor unpaired.');load();}catch(e){msg('Unpair failed: device unreachable.',true);}});\n"
  "$('resetBtn').addEventListener('click',async()=>{if(!confirm('Factory reset? This erases the name, pairing, admin password and Wi-Fi network. The sensor restarts into setup mode.'))return;\n"
  "try{const r=await post('/api/factory-reset');if(!r.ok){msg('Factory reset failed ('+r.status+').',true);return;}\n"
  "msg('Reset requested. Sensor is restarting...');}catch(e){msg('Factory reset failed: device unreachable.',true);}});\n"
  "$('setupKeyBtn').addEventListener('click',async()=>{\n"
  "try{const r=await fetch('/api/setup-network',{cache:'no-store'});\n"
  "if(!r.ok){msg('Could not read the setup Wi-Fi key ('+r.status+').',true);return;}\n"
  "const d=await r.json();msg('Setup Wi-Fi '+d.ssid+', key: '+d.password);}\n"
  "catch(e){msg('Could not read the setup Wi-Fi key: device unreachable.',true);}});\n"
  "$('otaInfoBtn').addEventListener('click',()=>msg('Upload a compiled ESP32 .bin with a version number higher than the installed one. The device checks the SHA-256 the page calculates, then restarts. If the new firmware cannot reconnect to Wi-Fi within five minutes, the sensor goes back to the previous firmware by itself.',false));\n"
  "$('otaBtn').addEventListener('click',async()=>{const file=$('otaFile').files&&$('otaFile').files[0];\n"
  "if(!file){msg('Choose a .bin file first.',true);return;}if(!confirm('Install new firmware now?'))return;\n"
  "try{msg('Calculating checksum...');const buffer=await file.arrayBuffer();\n"
  "const digest=await crypto.subtle.digest('SHA-256',buffer);\n"
  "const hex=[...new Uint8Array(digest)].map(b=>b.toString(16).padStart(2,'0')).join('');\n"
  "const ver=prompt('New firmware version, dotted numbers higher than '+(currentFw||'the installed one')+':','');\n"
  "if(!ver){msg('OTA cancelled: a firmware version is required.',true);return;}\n"
  "const fd=new FormData();fd.append('firmware',file);\n"
  "msg('Uploading...');\n"
  "const r=await fetch('/api/ota',{method:'POST',headers:{'X-Firmware-Version':ver,'X-Firmware-SHA256':hex},body:fd});\n"
  "const t=await r.text();if(!r.ok){msg('OTA failed: '+t,true);return;}\n"
  "msg('OTA installed. Device restarting...');}\n"
  "catch(e){msg('OTA failed: '+(e&&e.message?e.message:'device unreachable'),true);}});\n"
  "load();\n"
  "</script></body></html>"
;

/* ----------------------------------------------------------------- handlers */

void handleRoot() {
  server.sendHeader("Cache-Control", "no-store");
  server.sendHeader("Location", "/ui");
  server.send(302, "text/plain", "Redirecting to /ui");
}

void sendStatus() {
  bool pairedToRequester = false;
  if (pairedTvId.length() > 0 && server.hasArg("tvId")) {
    String requested = server.arg("tvId");
    pairedToRequester = isSafeIdentifier(requested) && secureEquals(requested, pairedTvId);
  }
  size_t length = buildStatusJson(statusJsonBuffer, sizeof(statusJsonBuffer), pairedToRequester);
  sendCors();
  server.sendHeader("Cache-Control", "no-store");
  if (length == 0) {
    server.send(500, "application/json", "{\"ok\":false,\"error\":\"status did not fit\"}");
    return;
  }
  server.send_P(200, "application/json", statusJsonBuffer, length);
}

void handleRootJsonLegacy() {
  sendStatus();
}

void handleStatus() {
  sendStatus();
}

void handleAdminUi() {
  server.sendHeader("X-Frame-Options", "DENY");
  server.sendHeader("Content-Security-Policy", "frame-ancestors 'none'");
  server.send_P(200, "text/html; charset=utf-8", ADMIN_PAGE_HTML);
}

void handleRename() {
  if (!beginJsonWrite(false)) return;

  String requestedName;
  JsonFieldResult field = jsonFindStringField(jsonBody, jsonBodyLength, "name", &requestedName);
  if (field == JSON_INVALID) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid JSON body\"}");
    return;
  }
  if (field == JSON_FIELD_MISSING || requestedName.length() == 0) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing name field\"}");
    return;
  }

  String newName = buildBroadcastName(requestedName);
  if (newName != roomName) {
    roomName = newName;
    preferences.putString("room", roomName);
    updateMdnsTxt();
  }

  char reply[256];
  JsonOut o;
  jsonOutInit(o, reply, sizeof(reply));
  jsonOutRaw(o, "{\"ok\":true,\"name\":");
  jsonOutString(o, roomName.c_str(), roomName.length());
  jsonOutRaw(o, "}");
  if (o.overflow) {
    server.send(200, "application/json", "{\"ok\":true}");
  } else {
    server.send_P(200, "application/json", reply, o.len);
  }

  Serial.print("[RENAME] Updated sensor name: ");
  Serial.println(roomName);
}

void handlePair() {
  if (!beginJsonWrite(true)) return;

  String tvId;
  JsonFieldResult field = jsonFindStringField(jsonBody, jsonBodyLength, "tvId", &tvId);
  if (field == JSON_INVALID) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid JSON body\"}");
    return;
  }
  if (field == JSON_FIELD_MISSING || !isSafeIdentifier(tvId)) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"missing or invalid tvId\"}");
    return;
  }

  if (pairedTvId.length() > 0 && pairedTvId != tvId) {
    server.send(409, "application/json", "{\"ok\":false,\"error\":\"already paired\"}");
    return;
  }

  if (pairedTvId != tvId) {
    pairedTvId = tvId;
    preferences.putString("pairedTvId", pairedTvId);
    updateMdnsTxt();
  }
  server.send(200, "application/json", "{\"ok\":true,\"paired\":true}");
}

void handleUnpair() {
  if (!beginJsonWrite(true)) return;
  if (!bodyIsEmptyOrJsonObject()) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid JSON body\"}");
    return;
  }

  pairedTvId = "";
  preferences.putString("pairedTvId", pairedTvId);
  updateMdnsTxt();
  server.send(200, "application/json", "{\"ok\":true,\"paired\":false}");
}

void handleFactoryReset() {
  if (!beginJsonWrite(true)) return;
  if (!bodyIsEmptyOrJsonObject()) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid JSON body\"}");
    return;
  }

  server.send(200, "application/json", "{\"ok\":true,\"reset\":true,\"restarting\":true}");
  delay(250);  // let the response leave before the radio goes down
  eraseEverythingAndRestart();
}

/*
 * FW-13: factory reset used to clear only this app's own settings. The Wi-Fi
 * network name and password live in a separate store owned by the Wi-Fi
 * driver, so a "reset" sensor still knew the home Wi-Fi password, which matters
 * the moment it is given away or sold. Both the admin endpoint and the
 * physical button now erase both, and the sensor restarts into setup mode.
 *
 * The setup network's own key (M32) is kept, in its own store, so a key the
 * owner has written down stays right.
 */
void eraseEverythingAndRestart() {
  preferences.clear();
  WiFi.disconnect(true, true);  // second argument erases the saved network
  delay(100);
  ESP.restart();
}

void handleAdminPasswordChange() {
  if (!beginJsonWrite(false)) return;

  String password;
  JsonFieldResult field = jsonFindStringField(jsonBody, jsonBodyLength, "password", &password);
  if (field == JSON_INVALID) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"invalid JSON body\"}");
    return;
  }
  password.trim();

  if (password.length() < MIN_ADMIN_PASSWORD_LENGTH) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"password too short\"}");
    return;
  }
  if (password.length() > MAX_ADMIN_PASSWORD_LENGTH) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"password too long\"}");
    return;
  }
  for (size_t i = 0; i < password.length(); i++) {
    uint8_t c = (uint8_t)password.charAt(i);
    if (c < 0x20 || c == 0x7F) {
      server.send(400, "application/json",
                  "{\"ok\":false,\"error\":\"password contains control characters\"}");
      return;
    }
  }
  if (password == DEFAULT_ADMIN_PASSWORD) {
    server.send(400, "application/json", "{\"ok\":false,\"error\":\"choose a different password\"}");
    return;
  }

  storeAdminPassword(password);
  server.send(200, "application/json", "{\"ok\":true}");
}

/** M32: the setup network's key, for a signed-in owner who has no serial console to hand. */
void handleSetupNetwork() {
  if (!requireAdminAuth()) return;
  if (!requirePasswordRotationForSensitiveWrite()) return;
  sendCors();
  server.sendHeader("Cache-Control", "no-store");

  char reply[160];
  JsonOut o;
  jsonOutInit(o, reply, sizeof(reply));
  jsonOutRaw(o, "{\"ok\":true,\"ssid\":");
  jsonOutString(o, SETUP_PORTAL_SSID, strlen(SETUP_PORTAL_SSID));
  jsonOutRaw(o, ",\"password\":");
  jsonOutString(o, setupPortalKey.c_str(), setupPortalKey.length());
  jsonOutRaw(o, "}");
  if (o.overflow) {
    server.send(500, "application/json", "{\"ok\":false,\"error\":\"reply did not fit\"}");
    return;
  }
  server.send_P(200, "application/json", reply, o.len);
}

/* ---------------------------------------------------------------------- OTA */

/** Parses "7.0.12" (an optional leading v allowed) into up to 4 numbers. Returns how many, or 0 if it is not one. */
int parseVersion(const String &text, uint32_t parts[4]) {
  String trimmed = text;
  trimmed.trim();
  if (trimmed.startsWith("v") || trimmed.startsWith("V")) trimmed = trimmed.substring(1);
  int count = 0;
  uint32_t value = 0;
  bool haveDigit = false;
  for (size_t i = 0; i <= trimmed.length(); i++) {
    char ch = (i < trimmed.length()) ? trimmed.charAt(i) : '.';
    if (ch >= '0' && ch <= '9') {
      if (value > 99999) return 0;
      value = value * 10 + (uint32_t)(ch - '0');
      haveDigit = true;
    } else if (ch == '.') {
      if (!haveDigit || count == 4) return 0;
      parts[count++] = value;
      value = 0;
      haveDigit = false;
    } else {
      return 0;
    }
  }
  return count;
}

/** Negative, zero or positive as a is lower than, equal to or higher than b. Missing parts count as 0. */
int compareVersions(const uint32_t a[4], int aCount, const uint32_t b[4], int bCount) {
  for (int i = 0; i < 4; i++) {
    uint32_t x = (i < aCount) ? a[i] : 0;
    uint32_t y = (i < bCount) ? b[i] : 0;
    if (x != y) return (x < y) ? -1 : 1;
  }
  return 0;
}

/*
 * FW-02: the original registered OTA as
 *     server.on("/api/ota", HTTP_POST, [](){}, handleOtaUpdate);
 * with an EMPTY main handler, and then tried to send every response — including
 * success — from inside the upload callback. That is not how this API works:
 * the upload callback runs per chunk and cannot terminate the request, so the
 * client received no response and hung until timeout even when the flash
 * succeeded.
 *
 * Correct structure: validate and respond in the main handler, stream and hash
 * in the upload handler, and carry failure state between them.
 *
 * M31: an upload must carry X-Firmware-Version and X-Firmware-SHA256. They are
 * not headers a page may send to another site without a CORS preflight, and
 * the preflight is only answered for the sensor's own origin, so another
 * website cannot push firmware with the owner's saved credentials.
 */
void handleOtaUpload() {
  // Only a multipart request has an upload to read; anything else reaches this
  // callback through the raw path, and handleOtaFinish() reports that no
  // firmware file arrived.
  if (!server.header("Content-Type").startsWith("multipart/")) return;

  HTTPUpload &upload = server.upload();

  if (upload.status == UPLOAD_FILE_START) {
    otaValidationFailed = false;
    otaFailureReason = "";
    otaChecksumActive = false;
    otaImageReady = false;

    /*
     * FW-10: nothing is written unless the request is authorised and the
     * factory password has been changed. handleOtaFinish() still sends the
     * matching 401 / 428 / 429 and counts the failure.
     */
    if (checkAdminCredentials() != AUTH_OK || isDefaultPasswordActive()) {
      otaValidationFailed = true;
      otaFailureReason = "not authorised";
      return;
    }

    // FW-01: these headers are only readable because setup() now collects them.
    String requestedVersion = server.header("X-Firmware-Version");
    String requestedSha256 = server.header("X-Firmware-SHA256");
    requestedSha256.trim();
    requestedSha256.toLowerCase();

    // L65: the label is compared with the installed version, so a downgrade or a reinstall is refused.
    uint32_t requested[4] = {0, 0, 0, 0};
    uint32_t installed[4] = {0, 0, 0, 0};
    int requestedCount = parseVersion(requestedVersion, requested);
    int installedCount = parseVersion(String(FIRMWARE_VERSION), installed);
    if (requestedCount == 0) {
      otaValidationFailed = true;
      otaFailureReason = "firmware version must be dotted numbers, for example 7.0.1";
      return;
    }
    if (installedCount > 0 && compareVersions(requested, requestedCount, installed, installedCount) <= 0) {
      otaValidationFailed = true;
      otaFailureReason = String("firmware version must be higher than the installed ") + FIRMWARE_VERSION +
                         " (downgrades and reinstalls are refused)";
      return;
    }
    if (requestedSha256.length() != 64) {
      otaValidationFailed = true;
      otaFailureReason = "missing or invalid firmware sha256";
      return;
    }
    if (!upload.filename.endsWith(".bin")) {
      otaValidationFailed = true;
      otaFailureReason = "expected a .bin file";
      return;
    }

    requestedSha256.toCharArray(otaSha256Expected, sizeof(otaSha256Expected));

    mbedtls_sha256_init(&otaSha256Ctx);
    AMBIENT_SHA256_STARTS(&otaSha256Ctx, 0);
    otaChecksumActive = true;

    if (!Update.begin(UPDATE_SIZE_UNKNOWN, U_FLASH)) {
      Update.printError(Serial);
      otaValidationFailed = true;
      otaFailureReason = "could not begin update";
      mbedtls_sha256_free(&otaSha256Ctx);
      otaChecksumActive = false;
      return;
    }

    Serial.println("[OTA] Upload started.");
    return;
  }

  if (otaValidationFailed) return;  // drain remaining chunks silently

  if (upload.status == UPLOAD_FILE_WRITE) {
    if (otaChecksumActive) {
      AMBIENT_SHA256_UPDATE(&otaSha256Ctx, upload.buf, upload.currentSize);
    }
    if (Update.write(upload.buf, upload.currentSize) != upload.currentSize) {
      Update.printError(Serial);
      Update.abort();
      otaValidationFailed = true;
      otaFailureReason = "flash write failed";
    }
    return;
  }

  if (upload.status == UPLOAD_FILE_END) {
    if (otaChecksumActive) {
      AMBIENT_SHA256_FINISH(&otaSha256Ctx, otaSha256Digest);
      mbedtls_sha256_free(&otaSha256Ctx);
      otaChecksumActive = false;

      String actual = toHex(otaSha256Digest, sizeof(otaSha256Digest));
      if (!secureEquals(actual, String(otaSha256Expected))) {
        Update.abort();
        otaValidationFailed = true;
        otaFailureReason = "firmware sha256 mismatch";
        return;
      }
    }

    if (!Update.end(true)) {
      Update.printError(Serial);
      otaValidationFailed = true;
      otaFailureReason = "could not finalise update";
    } else {
      otaImageReady = true;
    }
    return;
  }

  if (upload.status == UPLOAD_FILE_ABORTED) {
    if (otaChecksumActive) {
      mbedtls_sha256_free(&otaSha256Ctx);
      otaChecksumActive = false;
    }
    Update.abort();
    otaValidationFailed = true;
    otaFailureReason = "upload aborted";
  }
}

/** Runs once, after the whole body has been received. Owns the response. */
void handleOtaFinish() {
  if (!requireAdminAuth()) return;
  if (!requirePasswordRotationForSensitiveWrite()) return;
  sendCors();

  /*
   * FW-19: success requires a finished image. A request that carried no
   * firmware file never runs the upload callback, so nothing is flagged.
   */
  if (otaValidationFailed || Update.hasError() || !otaImageReady) {
    String reason = otaFailureReason.length() > 0
                      ? otaFailureReason
                      : (otaImageReady ? "update failed" : "no firmware file received");
    otaValidationFailed = false;
    otaFailureReason = "";
    otaImageReady = false;
    server.send(400, "text/plain", reason);
    return;
  }

  server.send(200, "text/plain", "ok");
  Serial.println("[OTA] Update applied. Restarting.");
  delay(500);
  ESP.restart();
}

/*
 * M26: Arduino's start-up code marks a freshly installed image as good before
 * setup() even runs, unless this returns true, which left the health check
 * below with nothing to decide. The core already declares it with C linkage
 * (esp32-hal.h), so this definition takes that linkage. Do not spell out a C
 * linkage specifier anywhere in this sketch, not even in a comment: Arduino's
 * prototype generator then applies it to every prototype, setup() and loop()
 * included, and the sketch stops compiling.
 */
bool verifyRollbackLater() {
  return true;
}

bool runningImagePendingVerify() {
  const esp_partition_t *running = esp_ota_get_running_partition();
  if (running == nullptr) return false;
  esp_ota_img_states_t state;
  if (esp_ota_get_state_partition(running, &state) != ESP_OK) return false;
  return state == ESP_OTA_IMG_PENDING_VERIFY;
}

/*
 * FW-09 / M26: an image installed over the air is only kept once it has been
 * up for a while, connected to Wi-Fi and serving HTTP. If that has not
 * happened by OTA_ROLLBACK_DEADLINE_MS, the previous image is restored. A
 * restart before then (the setup portal timing out, a crash) also rolls back,
 * because the bootloader does that for an image still waiting to be verified.
 * An image flashed over USB is never in that state, so none of this applies.
 */
void serviceOtaHealthCheck() {
  if (otaValidityMarked) return;
  if (!otaPendingVerify) {
    otaValidityMarked = true;
    return;
  }
  unsigned long up = millis() - bootMillis;
  if (up > OTA_HEALTH_DELAY_MS && httpServerStarted && WiFi.status() == WL_CONNECTED) {
    if (esp_ota_mark_app_valid_cancel_rollback() == ESP_OK) {
      Serial.println("[OTA] Health check passed; firmware marked valid.");
    }
    otaValidityMarked = true;
    return;
  }
  if (up > OTA_ROLLBACK_DEADLINE_MS) {
    Serial.println("[OTA] New firmware never became healthy. Rolling back to the previous firmware.");
    delay(100);
    esp_ota_mark_app_invalid_rollback_and_reboot();
    // Only reached if there was nothing to roll back to.
    Serial.println("[OTA] Rollback was not possible; keeping this firmware.");
    otaValidityMarked = true;
  }
}

/* ------------------------------------------------------------------ network */

/*
 * M27: read from the chip's eFuse, which is valid before Wi-Fi starts.
 * WiFi.macAddress() could return all zeros this early on core 3.x, giving
 * every sensor the same id and hostname. Same format as WiFi.macAddress().
 */
String readStationMac() {
  uint8_t mac[6] = {0, 0, 0, 0, 0, 0};
  esp_read_mac(mac, ESP_MAC_WIFI_STA);
  char buf[18];
  snprintf(buf, sizeof(buf), "%02X:%02X:%02X:%02X:%02X:%02X", mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  return String(buf);
}

String generatePortalKey() {
  // No 0/o, 1/l/i: the key is read off a serial console and typed on a phone.
  static const char alphabet[] = "abcdefghjkmnpqrstuvwxyz23456789";
  const uint32_t alphabetSize = sizeof(alphabet) - 1;
  String key;
  key.reserve(PORTAL_KEY_LENGTH);
  for (size_t i = 0; i < PORTAL_KEY_LENGTH; i++) key += alphabet[esp_random() % alphabetSize];
  return key;
}

/*
 * M32: the setup network used to be open. It appears whenever saved Wi-Fi
 * fails at boot (after a power cut, a router restart), and for three minutes
 * anyone nearby could move the sensor onto their own network. It now has a
 * WPA2 key, random per sensor (a key worked out from the MAC address could be
 * worked out by anyone, see FW-14), made once and kept in its own store so a
 * factory reset does not change it. It is printed on the serial console at
 * every boot and shown on the admin page to a signed-in owner.
 */
String loadSetupPortalKey() {
  Preferences setupStore;
  setupStore.begin("ambient-setup", false);
  String key = setupStore.getString("portalKey", "");
  if (key.length() < 8 || key.length() > 63) {
    key = generatePortalKey();
    setupStore.putString("portalKey", key);
  }
  setupStore.end();
  return key;
}

void setupNetwork() {
  WiFi.mode(WIFI_STA);

  WiFiManager wm;
  wm.setConfigPortalTimeout(180);

  // FW-11: offer the bare room name, so the field is not filled with the suffix
  // and the name cannot be damaged on its way back. The field holds up to four
  // bytes per character so a 24-character name in any script fits (M18).
  String bareRoomName = stripBroadcastSuffix(roomName, false);
  WiFiManagerParameter custom_room_name("room", "Sensor Location (e.g., Living Room)",
                                        bareRoomName.c_str(), (int)(SENSOR_NAME_MAX * 4));
  wm.addParameter(&custom_room_name);

  String customCSS =
    "<style>"
    "body{background:#000;color:#EAE6DA;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:.05em}"
    ".wrap{max-width:450px;margin:40px auto;padding:30px;background:rgba(26,29,20,.9);border-radius:16px;box-shadow:0 20px 50px rgba(0,0,0,.8);border:1px solid rgba(255,255,255,.1);text-align:center}"
    "h1{font-weight:700;letter-spacing:.3em;text-transform:uppercase;color:#D4CDA4;font-size:20px;margin-bottom:25px;border-bottom:1px solid rgba(255,255,255,.1);padding-bottom:15px}"
    "button{background:rgba(212,205,164,.1);border:1px solid #D4CDA4;color:#D4CDA4;padding:14px 24px;border-radius:8px;font-size:12px;font-weight:bold;text-transform:uppercase;letter-spacing:.2em;cursor:pointer;width:100%;margin-top:15px}"
    "button:hover{background:rgba(212,205,164,.2);color:#fff}"
    "input[type=text],input[type=password]{background:rgba(0,0,0,.5);border:1px solid rgba(255,255,255,.1);color:#EAE6DA;padding:14px;width:100%;box-sizing:border-box;margin-bottom:15px;border-radius:8px;font-size:14px;font-family:monospace}"
    "input::placeholder{color:rgba(255,255,255,.3)}"
    "input:focus{outline:none;border-color:rgba(212,205,164,.5)}"
    "div.c{background:rgba(255,255,255,.03);padding:15px;border-radius:8px;margin-bottom:15px;text-align:left;border:1px solid rgba(255,255,255,.05)}"
    "div.q{float:right;color:#A3B18A;font-family:monospace}"
    "a{color:#A3B18A;text-decoration:none;font-size:12px;text-transform:uppercase;letter-spacing:.1em;font-weight:bold}"
    "a:hover{color:#D4CDA4}"
    "div.msg{margin-bottom:20px;color:#A3B18A;font-size:12px;letter-spacing:.1em;text-transform:uppercase}"
    "</style>";
  wm.setCustomHeadElement(customCSS.c_str());

  Serial.print("[SETUP] If the setup network \"");
  Serial.print(SETUP_PORTAL_SSID);
  Serial.print("\" opens, its Wi-Fi key is: ");
  Serial.println(setupPortalKey);

  if (!wm.autoConnect(SETUP_PORTAL_SSID, setupPortalKey.c_str())) {
    Serial.println("Failed to connect... restarting.");
    ESP.restart();
  }

  String portalName = buildBroadcastName(String(custom_room_name.getValue()));
  if (portalName != roomName) {
    roomName = portalName;
    preferences.putString("room", roomName);
  }

  /*
   * FW-14: this used to open a second hotspot, named after the room, until the
   * sensor was paired, with a password derived from the MAC address that
   * anyone could work out. Nothing used it. It is gone.
   */
  WiFi.mode(WIFI_STA);

  Serial.println("\n--- CONNECTED! ---");
  Serial.print("Room Name Saved As: ");
  Serial.println(roomName);
  Serial.print("WiFi STA IP: ");
  Serial.println(WiFi.localIP());
}

/*
 * L62: the TXT record no longer carries the paired TV's id, only whether the
 * sensor is paired. M33: name and paired are refreshed whenever they change,
 * instead of only at boot.
 */
void setupMdns() {
  if (MDNS.begin(hostName.c_str())) {
    mdnsStarted = true;
    MDNS.addService("http", "tcp", 80);
    MDNS.addServiceTxt("http", "tcp", "id", macAddress.c_str());
    MDNS.addServiceTxt("http", "tcp", "path", "/api/status");
    MDNS.addServiceTxt("http", "tcp", "fw", FIRMWARE_VERSION);
    updateMdnsTxt();
    Serial.print("mDNS: http://");
    Serial.print(hostName);
    Serial.println(".local");
  } else {
    Serial.println("mDNS failed to start");
  }
}

void updateMdnsTxt() {
  if (!mdnsStarted) return;
  MDNS.addServiceTxt("http", "tcp", "name", roomName.c_str());
  MDNS.addServiceTxt("http", "tcp", "paired", pairedTvId.length() > 0 ? "true" : "false");
}

/* ------------------------------------------------------------ colour sensor */

bool tcsWrite(uint8_t reg, uint8_t value) {
  Wire.beginTransmission(TCS_ADDRESS);
  Wire.write((uint8_t)(TCS_COMMAND | reg));
  Wire.write(value);
  return Wire.endTransmission() == 0;
}

bool tcsRead(uint8_t reg, uint8_t *out, size_t length) {
  Wire.beginTransmission(TCS_ADDRESS);
  Wire.write((uint8_t)(TCS_COMMAND | TCS_AUTO_INCREMENT | reg));
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(TCS_ADDRESS, length, true) != length) return false;
  for (size_t i = 0; i < length; i++) out[i] = (uint8_t)Wire.read();
  return true;
}

/*
 * Applies TCS_RANGES[tcsRangeIndex]. Integration is stopped, reconfigured and
 * restarted, so a reading never mixes two settings.
 */
bool tcsApplyRange() {
  const TcsRange &range = TCS_RANGES[tcsRangeIndex];
  if (!tcsWrite(TCS_REG_ENABLE, TCS_ENABLE_PON)) return false;
  if (!tcsWrite(TCS_REG_ATIME, (uint8_t)(256 - range.cycles))) return false;
  if (!tcsWrite(TCS_REG_CONTROL, range.gainCode)) return false;
  delay(3);  // the oscillator needs 2.4 ms after power-on before integration starts
  if (!tcsWrite(TCS_REG_ENABLE, (uint8_t)(TCS_ENABLE_PON | TCS_ENABLE_AEN))) return false;
  tcsCycleStartMs = millis();
  return true;
}

bool tcsInit() {
  uint8_t id = 0;
  if (!tcsRead(TCS_REG_ID, &id, 1)) return false;
  if (id != 0x44 && id != 0x4D && id != 0x10) return false;
  tcsRangeIndex = 2;
  return tcsApplyRange();
}

/*
 * The count at which the clear channel stops meaning anything: 1024 per
 * integration cycle up to 65535, and (DN40) about three quarters of that below
 * 150 ms, where the flicker of mains lighting clips first.
 */
uint32_t tcsSaturation(const TcsRange &range) {
  uint32_t saturation = (range.cycles >= 64) ? 65535u : 1024u * (uint32_t)range.cycles;
  if ((uint32_t)range.cycles * 24u < 1500u) saturation -= saturation / 4;
  return saturation;
}

void tcsMarkLost(const char *why) {
  if (tcsPresent) {
    Serial.print("[SENSOR] Colour sensor lost: ");
    Serial.println(why);
  }
  tcsPresent = false;
  haveFirstSample = false;
  currentLux = 0;
  currentTemp = 0;
  tcsLastRetryMs = millis();
}

/*
 * M29: lux and colour temperature from DN40. The library's calculateLux() and
 * calculateColorTemperature() ignored gain and integration time, skipped the
 * infrared correction and cast negative intermediate values to unsigned.
 */
void computeLight(uint16_t r, uint16_t g, uint16_t b, uint16_t c, const TcsRange &range, float *luxOut,
                  float *kelvinOut) {
  float ir = ((float)r + (float)g + (float)b - (float)c) / 2.0f;
  if (ir < 0.0f) ir = 0.0f;
  float r2 = (float)r - ir;
  float g2 = (float)g - ir;
  float b2 = (float)b - ir;

  float integrationMs = (float)range.cycles * 2.4f;
  float countsPerLux = (integrationMs * (float)range.gain) / (TCS_GLASS_ATTENUATION * TCS_DEVICE_FACTOR);
  float lux = (TCS_R_COEF * r2 + TCS_G_COEF * g2 + TCS_B_COEF * b2) / countsPerLux;
  if (!isfinite(lux) || lux < 0.0f) lux = 0.0f;

  // Below about 1 lux, or with no red left after the correction, colour cannot be measured: 0 means "no reading".
  float kelvin = 0.0f;
  if (lux >= 1.0f && r2 > 0.0f && b2 >= 0.0f) {
    kelvin = TCS_CT_COEF * (b2 / r2) + TCS_CT_OFFSET;
    if (!isfinite(kelvin) || kelvin < 1000.0f || kelvin > 25000.0f) kelvin = 0.0f;
  }
  *luxOut = lux;
  *kelvinOut = kelvin;
}

/*
 * E12: the reading is collected only once the chip reports a finished
 * integration (AVALID), instead of sleeping through the integration time
 * inside getRawData(), which blocked HTTP for 50 ms of every 250.
 *
 * M28: a sensor that does not answer is reported (sensorOk false) and retried
 * every SENSOR_RETRY_MS, instead of reading as a pitch-dark room.
 */
void serviceColourSensor() {
  unsigned long now = millis();
  if (!tcsPresent) {
    if (now - tcsLastRetryMs < SENSOR_RETRY_MS) return;
    tcsLastRetryMs = now;
    tcsPresent = tcsInit();
    if (tcsPresent) Serial.println("[SENSOR] Found TCS34725 colour sensor.");
    return;
  }

  if (now - lastReadTime < SENSOR_INTERVAL_MS) return;
  const TcsRange &range = TCS_RANGES[tcsRangeIndex];
  unsigned long integrationMs = ((unsigned long)range.cycles * 24UL) / 10UL + 3UL;
  if (now - tcsCycleStartMs < integrationMs) return;

  uint8_t status = 0;
  if (!tcsRead(TCS_REG_STATUS, &status, 1)) {
    tcsMarkLost("no answer on I2C");
    return;
  }
  if ((status & TCS_STATUS_AVALID) == 0) return;

  uint8_t raw[8];
  if (!tcsRead(TCS_REG_CDATAL, raw, sizeof(raw))) {
    tcsMarkLost("no answer on I2C");
    return;
  }
  lastReadTime = now;
  uint16_t c = (uint16_t)(raw[0] | (raw[1] << 8));
  uint16_t r = (uint16_t)(raw[2] | (raw[3] << 8));
  uint16_t g = (uint16_t)(raw[4] | (raw[5] << 8));
  uint16_t b = (uint16_t)(raw[6] | (raw[7] << 8));

  // M29: auto-ranging. A clipped reading means nothing: it is dropped and the next one taken less sensitively.
  uint32_t saturation = tcsSaturation(range);
  bool clipped = (uint32_t)c >= saturation - saturation / 10;
  if (clipped && tcsRangeIndex > 0) {
    tcsRangeIndex--;
    if (!tcsApplyRange()) tcsMarkLost("could not change range");
    return;
  }

  // Computed with the settings this reading was taken at, before any change below.
  float lux = 0.0f;
  float kelvin = 0.0f;
  computeLight(r, g, b, c, range, &lux, &kelvin);

  // Very dark for this range: the next, more sensitive one would still be well inside its limit.
  if (!clipped && tcsRangeIndex + 1 < TCS_RANGE_COUNT) {
    const TcsRange &next = TCS_RANGES[tcsRangeIndex + 1];
    uint32_t predicted = ((uint32_t)c * next.gain * next.cycles) / ((uint32_t)range.gain * range.cycles);
    if (predicted < tcsSaturation(next) / 2) {
      tcsRangeIndex++;
      if (!tcsApplyRange()) {
        tcsMarkLost("could not change range");
        return;
      }
    }
  }

  /*
   * FW-17, two faults in the smoothing:
   *
   * 1. A colour temperature of 0 means "too dark to measure", not "zero
   *    kelvin". "No reading" passes straight through, and the first real
   *    reading after it starts a fresh average.
   *
   * 2. Both values are sent as 16-bit numbers, so both are capped first.
   */
  const float alpha = 0.25f;
  if (!haveFirstSample) {
    luxAverage = lux;
    tempAverage = kelvin;
    haveFirstSample = true;
  } else {
    luxAverage = alpha * lux + (1.0f - alpha) * luxAverage;
    if (kelvin <= 0.0f || tempAverage <= 0.0f) {
      tempAverage = kelvin;
    } else {
      tempAverage = alpha * kelvin + (1.0f - alpha) * tempAverage;
    }
  }

  float luxOut = luxAverage > 65535.0f ? 65535.0f : luxAverage;
  float tempOut = tempAverage > 65535.0f ? 65535.0f : tempAverage;
  currentLux = (uint16_t)(luxOut + 0.5f);
  currentTemp = (uint16_t)(tempOut + 0.5f);
}

/* -------------------------------------------------------------------- setup */

void setup() {
  Serial.begin(115200);
  bootMillis = millis();

  pinMode(MOTION_PIN, INPUT_PULLDOWN);
  pinMode(RESET_BUTTON_PIN, INPUT_PULLUP);
  // M30: the breakout's white LED was left dimly on, adding its own light and colour to every reading.
  pinMode(SENSOR_LED_PIN, OUTPUT);
  digitalWrite(SENSOR_LED_PIN, LOW);

  // Wi-Fi's radio is also the random number generator's entropy source, so it
  // starts before any salt or key is made.
  WiFi.mode(WIFI_STA);
  macAddress = readStationMac();
  hostName = "ambient-" + macAddress;
  hostName.replace(":", "");
  hostName.toLowerCase();

  Wire.begin();
  tcsPresent = tcsInit();
  tcsLastRetryMs = millis();
  Serial.println(tcsPresent ? "Found TCS34725 Color Sensor"
                            : "TCS34725 not detected; retrying every 10 seconds");

  preferences.begin("ambient-app", false);

  /*
   * L24: names stored by older firmware may carry the FW-11 damage. They are
   * repaired once, here, and marked; after that the repair never runs again,
   * so a real name that only looks damaged is left alone.
   */
  String storedName = preferences.getString("room", "New Sensor");
  if (preferences.getUChar("nameRules", 0) < NAME_RULES_VERSION) {
    storedName = stripBroadcastSuffix(storedName, true);
    preferences.putUChar("nameRules", NAME_RULES_VERSION);
  }
  roomName = buildBroadcastName(storedName);
  if (roomName != preferences.getString("room", "")) preferences.putString("room", roomName);
  pairedTvId = preferences.getString("pairedTvId", "");

  // FW-07: migrate any plaintext password written by earlier firmware.
  String legacyPlaintext = preferences.getString("adminPassword", "");
  adminPasswordSalt = preferences.getString("pwSalt", "");
  adminPasswordHash = preferences.getString("pwHash", "");
  adminPasswordIterations = preferences.getUInt("pwIter", 0);
  usingDefaultPassword = preferences.getBool("pwDefault", true);

  if (adminPasswordHash.length() == 0) {
    storeAdminPassword(legacyPlaintext.length() > 0 ? legacyPlaintext : String(DEFAULT_ADMIN_PASSWORD));
  }
  if (legacyPlaintext.length() > 0) {
    preferences.remove("adminPassword");
    Serial.println("[SECURITY] Migrated plaintext admin password to salted hash.");
  }

  setupPortalKey = loadSetupPortalKey();
  otaPendingVerify = runningImagePendingVerify();
  if (otaPendingVerify) Serial.println("[OTA] New firmware is on probation until it reconnects.");

  setupNetwork();
  setupMdns();

  /*
   * FW-01: without this, every server.header(...) call in this file returns an
   * empty string. This single omission broke CORS and OTA simultaneously.
   */
  const char *collectedHeaders[] = {
    "Origin",
    "Authorization",
    "X-Firmware-Version",
    "X-Firmware-SHA256",
    "Content-Type",
  };
  server.collectHeaders(collectedHeaders,
                        sizeof(collectedHeaders) / sizeof(collectedHeaders[0]));

  server.on("/", HTTP_GET, handleRoot);
  server.on("/api/root-status", HTTP_GET, handleRootJsonLegacy);
  server.on("/ui", HTTP_GET, handleAdminUi);
  server.on("/api/status", HTTP_GET, handleStatus);
  server.on("/api/setup-network", HTTP_GET, handleSetupNetwork);
  onJsonPost("/api/name", handleRename);
  onJsonPost("/api/pair", handlePair);
  onJsonPost("/api/admin-password", handleAdminPasswordChange);
  onJsonPost("/api/unpair", handleUnpair);
  onJsonPost("/api/factory-reset", handleFactoryReset);
  server.on("/api/ota", HTTP_POST, handleOtaFinish, handleOtaUpload);

  server.on("/", HTTP_OPTIONS, handleOptions);
  server.on("/ui", HTTP_OPTIONS, handleOptions);
  server.on("/api/status", HTTP_OPTIONS, handleOptions);
  server.on("/api/root-status", HTTP_OPTIONS, handleOptions);
  server.on("/api/setup-network", HTTP_OPTIONS, handleOptions);
  server.on("/api/name", HTTP_OPTIONS, handleOptions);
  server.on("/api/pair", HTTP_OPTIONS, handleOptions);
  server.on("/api/admin-password", HTTP_OPTIONS, handleOptions);
  server.on("/api/unpair", HTTP_OPTIONS, handleOptions);
  server.on("/api/factory-reset", HTTP_OPTIONS, handleOptions);
  server.on("/api/ota", HTTP_OPTIONS, handleOptions);

  server.onNotFound([]() {
    sendCors();
    server.send(404, "application/json", "{\"ok\":false,\"error\":\"not found\"}");
  });

  server.begin();
  httpServerStarted = true;
  Serial.println("[HTTP] Server started.");
}

/* --------------------------------------------------------------------- loop */

void loop() {
  server.handleClient();
  serviceOtaHealthCheck();

  // Physical factory-reset button.
  if (digitalRead(RESET_BUTTON_PIN) == LOW) {
    if (resetPressStartMs == 0) {
      resetPressStartMs = millis();
    } else if (millis() - resetPressStartMs >= RESET_HOLD_MS) {
      Serial.println("[RESET] Hold detected. Erasing settings and Wi-Fi, then restarting.");
      eraseEverythingAndRestart();
    }
  } else {
    resetPressStartMs = 0;
  }

  /*
   * FW-04 / E12: the colour sensor is read about every 250 ms, without ever
   * waiting on it, so server.handleClient() above is never starved.
   */
  serviceColourSensor();

  // Motion is read on its own timer, so it keeps working without the colour sensor.
  if (millis() - lastMotionRead >= SENSOR_INTERVAL_MS) {
    lastMotionRead = millis();
    isMotion = (digitalRead(MOTION_PIN) == HIGH);
  }

  if (millis() - lastSerialPrint > SERIAL_INTERVAL_MS) {
    lastSerialPrint = millis();
    Serial.print("[TELEMETRY] lux=");
    Serial.print(currentLux);
    Serial.print(" tempK=");
    Serial.print(currentTemp);
    Serial.print(" motion=");
    Serial.print(isMotion ? "1" : "0");
    Serial.print(" sensorOk=");
    Serial.println(sensorReadingValid() ? "1" : "0");
  }
}
