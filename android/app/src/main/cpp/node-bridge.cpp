#include <jni.h>
#include <android/log.h>
#include <node.h>

#include <cstdlib>
#include <string>
#include <unistd.h>

namespace {
constexpr const char* kLogTag = "NomrehLocalRuntime";

std::string fromJava(JNIEnv* env, jstring value) {
  if (value == nullptr) return {};
  const char* chars = env->GetStringUTFChars(value, nullptr);
  if (chars == nullptr) return {};
  std::string result(chars);
  env->ReleaseStringUTFChars(value, chars);
  return result;
}
}  // namespace

extern "C" JNIEXPORT jint JNICALL
Java_ir_nomreh_app_LocalNodeRuntime_runNode(JNIEnv* env,
                                            jclass,
                                            jstring app_directory,
                                            jstring data_directory,
                                            jint port) {
  const std::string app = fromJava(env, app_directory);
  const std::string data = fromJava(env, data_directory);
  if (app.empty() || data.empty() || port < 1024 || port > 65535) {
    __android_log_print(ANDROID_LOG_ERROR, kLogTag, "Invalid embedded server configuration");
    return 64;
  }
  if (chdir(app.c_str()) != 0) {
    __android_log_print(ANDROID_LOG_ERROR, kLogTag, "Cannot open the private application directory: %s", app.c_str());
    return 72;
  }
  if (setenv("NODE_ENV", "production", 1) != 0 ||
      setenv("NEXT_TELEMETRY_DISABLED", "1", 1) != 0 ||
      setenv("NOMREH_ANDROID", "1", 1) != 0 ||
      setenv("NOMREH_DATA_DIR", data.c_str(), 1) != 0 ||
      setenv("NOMREH_COOKIE_SECURE", "0", 1) != 0) {
    __android_log_print(ANDROID_LOG_ERROR, kLogTag, "Could not set the private runtime environment");
    return 70;
  }

  const std::string port_text = std::to_string(port);
  const std::string glossary = data + "/glossary";
  if (setenv("NOMREH_GLOSSARY", glossary.c_str(), 1) != 0 ||
      setenv("PORT", port_text.c_str(), 1) != 0 ||
      setenv("HOSTNAME", "127.0.0.1", 1) != 0 ||
      setenv("NOMREH_HOST", "127.0.0.1", 1) != 0) {
    __android_log_print(ANDROID_LOG_ERROR, kLogTag, "Could not bind the app server to the phone only");
    return 70;
  }

  // Run the production Next.js standalone entry point in-process. The phone never needs a separate
  // server, a shell, a local PC, or an address to configure. node::Start owns the event loop until
  // Android stops the app process.
  char executable[] = "node";
  char entry[] = "server.js";
  char* arguments[] = {executable, entry, nullptr};
  __android_log_print(ANDROID_LOG_INFO, kLogTag, "Starting the complete Nomreh platform at 127.0.0.1:%d", port);
  const int exit_code = node::Start(2, arguments);
  __android_log_print(ANDROID_LOG_ERROR, kLogTag, "Embedded Node.js stopped with exit code %d", exit_code);
  return exit_code;
}
