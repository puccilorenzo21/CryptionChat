# ##############################################################################
# ## 1. REGOLE DI BASE ANDROID
# ##############################################################################
-keepattributes SourceFile,LineNumberTable
-keepattributes Signature
-keepattributes *Annotation*
-keepattributes EnclosingMethod
-keepattributes InnerClasses
-keepattributes Exceptions

# Eccezioni e Viste Custom
-keep public class * extends java.lang.Exception
-keep public class * extends android.view.View {
    public <init>(android.content.Context);
    public <init>(android.content.Context, android.util.AttributeSet);
    public <init>(android.content.Context, android.util.AttributeSet, int);
    public void set*(...);
}

# Parcelable e Enum
-keepclassmembers class * implements android.os.Parcelable {
  public static final android.os.Parcelable$Creator *;
}
-keepclassmembers enum * {
    public static **[] values();
    public static ** valueOf(java.lang.String);
}

# SearchView e componenti UI
-keep class androidx.appcompat.widget.SearchView { *; }

# ##############################################################################
# ## 2. WEBRTC & CHIAMATE (CRITICO)
# ##############################################################################
-keep class org.webrtc.** { *; }
-keep class org.jni_zero.** { *; }
-keep class com.lollo1344.cryptionchat.WebRtcClient { *; }
-keep class com.lollo1344.cryptionchat.WebRtcSignal { *; }
-keep class com.lollo1344.cryptionchat.SignalData { *; }

# ##############################################################################
# ## 3. RETROFIT, GSON & NETWORKING
# ##############################################################################
-dontwarn retrofit2.**
-keep class retrofit2.** { *; }
-keepattributes Signature
-keepattributes Exceptions

-dontwarn okhttp3.**
-keep class okhttp3.** { *; }
-keep interface okhttp3.** { *; }
-dontwarn okio.**
-keep class okio.** { *; }

-keepclassmembers,allowobfuscation class * {
    @com.google.gson.annotations.SerializedName <fields>;
}
-keep class com.google.gson.reflect.TypeToken { *; }

# ##############################################################################
# ## 4. LIBRERIE DI TERZE PARTI
# ##############################################################################
-keepnames class kotlinx.coroutines.internal.MainDispatcherFactory {}
-keepnames class kotlinx.coroutines.android.AndroidDispatcherFactory {}
-keepnames class kotlinx.coroutines.android.AndroidExceptionPreHandler {}
-keepclassmembernames class kotlinx.** {
    volatile <fields>;
}

-keep public class * implements com.bumptech.glide.module.GlideModule
-keep public class * extends com.bumptech.glide.module.AppGlideModule
-keep public enum com.bumptech.glide.load.ImageHeaderParser$ImageType { *; }

-keep class com.yalantis.ucrop.** { *; }
-keep interface com.yalantis.ucrop.** { *; }

-keep class ja.burhanrashid52.photoeditor.** { *; }
-keep interface ja.burhanrashid52.photoeditor.** { *; }

-keep class com.google.zxing.** { *; }
-keep class com.journeyapps.barcodescanner.** { *; }

-keep class androidx.security.crypto.** { *; }

# ##############################################################################
# ## 5. MODELLI DATI DELL'APP E SICUREZZA RELEASE
# ##############################################################################
-keep public interface com.lollo1344.cryptionchat.ApiService { *; }
-keep class com.lollo1344.cryptionchat.WhisperLib { *; }
-keep class com.lollo1344.cryptionchat.SecureGlideModule { *; }
-keep class com.lollo1344.cryptionchat.AppDatabase { *; }
-keep class com.lollo1344.cryptionchat.*Entity { *; }
-keep class com.lollo1344.cryptionchat.*Dao { *; }
-keep class com.lollo1344.cryptionchat.*Dao_Impl { *; }
-keep class * extends android.app.Activity
-keep class * extends android.app.Service
-keep class * extends android.content.BroadcastReceiver
-keep class * extends android.app.Application
-keep class * extends android.content.ContentProvider

# Keep Gson-serialized model fields (without disabling obfuscation of helper/security classes)
-keep class com.lollo1344.cryptionchat.DataModelsKt { *; }
-keep class com.lollo1344.cryptionchat.FileMetadata { *; }
-keep class com.lollo1344.cryptionchat.PendingMessage { *; }
-keep class com.lollo1344.cryptionchat.*Response { *; }
-keep class com.lollo1344.cryptionchat.*Data { *; }
-keep class com.lollo1344.cryptionchat.*Payload { *; }
-keep class com.lollo1344.cryptionchat.*Notice { *; }
-keep class com.lollo1344.cryptionchat.*State { *; }
-keep class com.lollo1344.cryptionchat.*Header { *; }
-keep class com.lollo1344.cryptionchat.*Record { *; }
-keep class com.lollo1344.cryptionchat.*Wrapper { *; }
-keep class com.lollo1344.cryptionchat.*Item { *; }
-keep class com.lollo1344.cryptionchat.*Info { *; }
-keep class com.lollo1344.cryptionchat.*Meta { *; }
-keep class com.lollo1344.cryptionchat.Message { *; }
-keep class com.lollo1344.cryptionchat.Group { *; }
-keep class com.lollo1344.cryptionchat.GroupMember { *; }
-keep class com.lollo1344.cryptionchat.User { *; }
-keep class com.lollo1344.cryptionchat.SearchUser { *; }
-keep class com.lollo1344.cryptionchat.IncomingCall { *; }
-keep class com.lollo1344.cryptionchat.ReadReceipt { *; }
-keep class com.lollo1344.cryptionchat.Reaction { *; }
-keep class com.lollo1344.cryptionchat.NewMessageNotification { *; }
-keep class com.lollo1344.cryptionchat.IncomingCallDetails { *; }
-keep class com.lollo1344.cryptionchat.PredefinedImage { *; }
-keep class com.lollo1344.cryptionchat.KeyDistributionItem { *; }
-keep class com.lollo1344.cryptionchat.PeerIdentityKeyData { *; }
-keep class com.lollo1344.cryptionchat.PreKeyBundleData { *; }
-keep class com.lollo1344.cryptionchat.PreKeyCountData { *; }
-keep class com.lollo1344.cryptionchat.OneTimePreKey { *; }
-keep class com.lollo1344.cryptionchat.LocalIdentityKeys { *; }
-keep class com.lollo1344.cryptionchat.SignedPreKeyRecord { *; }
-keep class com.lollo1344.cryptionchat.SpkHistoryWrapper { *; }
-keep class com.lollo1344.cryptionchat.OpkStoreWrapper { *; }
-keep class com.lollo1344.cryptionchat.RatchetSessionState { *; }
-keep class com.lollo1344.cryptionchat.RatchetHeader { *; }
-keep class com.lollo1344.cryptionchat.SenderKeyState { *; }
-keep class com.lollo1344.cryptionchat.X3dhInitHeader { *; }
-keep class com.lollo1344.cryptionchat.X3dhPreKeyBundle { *; }
-keep class com.lollo1344.cryptionchat.CachedGroupMeta { *; }
-keep class com.lollo1344.cryptionchat.CachedChatMeta { *; }
-keep class com.lollo1344.cryptionchat.*Helper$* { <fields>; <init>(...); }
-keep class com.lollo1344.cryptionchat.E2eeSessionOrchestrator$* { <fields>; <init>(...); }
-keep class com.lollo1344.cryptionchat.IdentityKeyManager$* { <fields>; <init>(...); }
-keep class com.lollo1344.cryptionchat.LocalChatMetaCache$* { <fields>; <init>(...); }
-keep class com.lollo1344.cryptionchat.LocalGroupCache$* { <fields>; <init>(...); }
-keep class com.lollo1344.cryptionchat.PendingMessageManager$* { <fields>; <init>(...); }

# Strip verbose/debug/info logs from release builds
-assumenosideeffects class android.util.Log {
    public static int v(...);
    public static int d(...);
    public static int i(...);
}

# --- VOSK & JNA RULES ---
-keep class com.sun.jna.** { *; }
-keepclassmembers class * extends com.sun.jna.** { *; }
-keep class org.vosk.** { *; }
-dontwarn java.awt.*
-dontwarn com.sun.jna.**

# --- SHIZUKU ---
-keep class rikka.shizuku.** { *; }
-keep class moe.shizuku.** { *; }

# --- SQLCIPHER RULES ---
-keep class net.zetetic.** { *; }
-dontwarn net.zetetic.**
-keep class net.sqlcipher.** { *; }
-dontwarn net.sqlcipher.**