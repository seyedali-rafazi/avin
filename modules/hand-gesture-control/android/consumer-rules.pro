# Local Expo Module
-keep class expo.modules.handgesturecontrol.** { *; }

# MediaPipe Core, Tasks & JNI bindings
-keep class com.google.mediapipe.** { *; }
-keep interface com.google.mediapipe.** { *; }
-keep class * implements com.google.mediapipe.** { *; }
-keep class com.google.ai.edge.** { *; }
-keep class org.tensorflow.lite.** { *; }
-dontwarn com.google.mediapipe.**
-dontwarn com.google.ai.edge.**
-dontwarn org.tensorflow.lite.**

# Google Flogger (fixes Graph.<clinit> ExceptionInInitializerError under R8 Full Mode)
-keep class com.google.common.flogger.** { *; }
-keepclassmembers class com.google.common.flogger.** { *; }
-keep class * extends com.google.common.flogger.backend.Platform { *; }
-dontwarn com.google.common.flogger.**

# Protocol Buffers (used by MediaPipe graph configs)
-keep class com.google.protobuf.** { *; }
-keepclassmembers class * extends com.google.protobuf.GeneratedMessageLite { *; }
-dontwarn com.google.protobuf.**

# Preserve stack/reflection metadata under R8 Full Mode
-keepattributes *Annotation*,Signature,InnerClasses,EnclosingMethod,SourceFile,LineNumberTable
