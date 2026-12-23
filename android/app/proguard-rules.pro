# BUILD-02: R8 is now enabled for release builds. Capacitor relies on
# reflection to find plugins and on the @JavascriptInterface bridge, both of
# which R8 will strip or rename without these rules.
#
# E32: this used to keep ALL of com.getcapacitor.** (every class, every
# member), which switched shrinking off for the whole framework. Capacitor's
# own AAR already ships consumer rules for what it reaches by reflection
# (node_modules/@capacitor/android/capacitor/proguard-rules.pro): plugin
# classes annotated @CapacitorPlugin / @NativePlugin, every subclass of
# com.getcapacitor.Plugin, and Cordova plugin subclasses. The rules below
# restate the part this app depends on, so a future Capacitor that drops them
# cannot break the release build silently, and keep the annotation types the
# bridge reads at runtime. Everything else in com.getcapacitor is ordinary code
# that R8 may now shrink and rename.
#
# If a release build ever fails at runtime with a ClassNotFoundException or
# NoSuchMethodException naming com.getcapacitor, the quickest safe fix is to
# put back "-keep class com.getcapacitor.** { *; }" and report it.

# Plugins are instantiated by class name (capacitor.plugins.json and the
# built-in plugins) and their methods are found by annotation.
-keep public class * extends com.getcapacitor.Plugin { *; }
-keep @com.getcapacitor.annotation.CapacitorPlugin public class * { *; }
-keep @com.getcapacitor.NativePlugin public class * { *; }

# The Plugin base class itself: PluginHandle collects plugin methods with
# getMethods(), which includes the inherited @PluginMethod methods declared
# here (addListener, removeAllListeners, checkPermissions,
# requestPermissions). JavaScript calls them by name, so they must keep their
# names and annotations.
-keep class com.getcapacitor.Plugin { *; }

# The annotations the bridge reads with getAnnotation() at runtime, including
# their element methods (name(), permissions(), alias() ...).
-keep @interface com.getcapacitor.annotation.** { *; }
-keep @interface com.getcapacitor.PluginMethod { *; }
-keep @interface com.getcapacitor.NativePlugin { *; }

# Capacitor's own JS bridge entry point (MessageHandler.postMessage) is covered
# by the @JavascriptInterface rule below, as is AmbientNative.

# AND-06: the AmbientNative bridge is only reachable by name from JavaScript.
-keepclassmembers class com.ambient.canvas.overlay.MainActivity$AmbientNativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

-keep class com.ambient.canvas.overlay.MainActivity { *; }
-keep class com.ambient.canvas.overlay.AmbientDreamService { *; }

# Cordova plugin shims bridged by Capacitor
-keep class org.apache.cordova.** { *; }

-keepattributes JavascriptInterface, Signature, *Annotation*, SourceFile, LineNumberTable
-renamesourcefileattribute SourceFile
