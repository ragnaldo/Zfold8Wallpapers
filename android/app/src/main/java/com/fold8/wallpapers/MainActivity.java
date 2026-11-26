package com.fold8.wallpapers;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.graphics.Insets;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Hospeda o app web (assets/www) num WebView servido por uma origem https local,
 * para que fetch() dos modelos de IA funcione.
 *
 * Proteções de memória:
 *  - a foto é decodificada e reduzida aqui no Android (≤16 MP, suporta HEIC e
 *    fotos de 200 MP) antes de ir para o WebView;
 *  - se o processo do WebView morrer por falta de memória, o app NÃO fecha:
 *    recria o WebView e recarrega a foto.
 */
public class MainActivity extends Activity {

    private static final String HOST = "appassets.androidplatform.net";
    private static final String BASE = "https://" + HOST + "/";
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_NATIVE_PICK = 1002;
    private static final double MAX_SRC_PIXELS = 16e6;

    private final ExecutorService io = Executors.newSingleThreadExecutor();

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

    // imagem já preparada (reduzida) servida em /__shared
    private volatile byte[] imgBytes;
    private volatile String imgMime = "image/jpeg";
    private volatile String imgName = "imagem.jpg";
    private volatile int imgOrigW, imgOrigH;
    private boolean pageReady;
    private int crashes;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        createWebView();
        handleIntent(getIntent());
    }

    private void createWebView() {
        pageReady = false;
        web = new WebView(this);
        setContentView(web);

        // Edge-to-edge (Android 15+): respeita barras do sistema e recorte da câmera
        web.setOnApplyWindowInsetsListener((v, insets) -> {
            Insets i = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            v.setPadding(i.left, i.top, i.right, i.bottom);
            return WindowInsets.CONSUMED;
        });

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);

        // Mantém o renderizador com prioridade alta mesmo em segundo plano
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);

        web.addJavascriptInterface(new Bridge(), "AndroidBridge");
        web.setWebViewClient(new LocalClient());
        web.setWebChromeClient(new Chrome());
        web.loadUrl(BASE + "index.html");
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        handleIntent(intent);
    }

    private void handleIntent(Intent intent) {
        if (intent != null && Intent.ACTION_SEND.equals(intent.getAction())) {
            Uri uri = Build.VERSION.SDK_INT >= 33
                    ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                    : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (uri != null) prepareImage(uri);
        }
    }

    @SuppressWarnings("deprecation")
    @Override
    public void onBackPressed() {
        if (web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }

    // ---------- Escolher e preparar a imagem ----------
    private void launchPicker(int requestCode) {
        Intent pick = new Intent(MediaStore.ACTION_PICK_IMAGES);
        pick.setType("image/*");
        try {
            startActivityForResult(pick, requestCode);
        } catch (ActivityNotFoundException e) {
            Intent get = new Intent(Intent.ACTION_GET_CONTENT);
            get.addCategory(Intent.CATEGORY_OPENABLE);
            get.setType("image/*");
            startActivityForResult(Intent.createChooser(get, "Escolher imagem"), requestCode);
        }
    }

    /** Decodifica (com rotação EXIF), reduz para ≤16 MP e guarda em memória. */
    private void prepareImage(Uri uri) {
        js("window.nativeImageLoading && window.nativeImageLoading()");
        io.execute(() -> {
            try {
                ContentResolver cr = getContentResolver();
                String srcMime = cr.getType(uri);
                final double[] k = {1};
                ImageDecoder.Source src = ImageDecoder.createSource(cr, uri);
                Bitmap bmp = ImageDecoder.decodeBitmap(src, (decoder, info, source) -> {
                    int w = info.getSize().getWidth(), h = info.getSize().getHeight();
                    k[0] = Math.min(1.0, Math.sqrt(MAX_SRC_PIXELS / ((double) w * h)));
                    if (k[0] < 1) {
                        decoder.setTargetSize(Math.max(1, (int) (w * k[0])), Math.max(1, (int) (h * k[0])));
                    }
                    decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                });
                boolean png = "image/png".equals(srcMime) || bmp.hasAlpha();
                ByteArrayOutputStream out = new ByteArrayOutputStream(8 << 20);
                bmp.compress(png ? Bitmap.CompressFormat.PNG : Bitmap.CompressFormat.JPEG, png ? 100 : 97, out);
                imgOrigW = (int) Math.round(bmp.getWidth() / k[0]);
                imgOrigH = (int) Math.round(bmp.getHeight() / k[0]);
                bmp.recycle();

                String name = displayName(uri);
                imgMime = png ? "image/png" : "image/jpeg";
                imgName = name.replaceFirst("\\.[^.]+$", "") + (png ? ".png" : ".jpg");
                imgBytes = out.toByteArray();
                runOnUiThread(this::pushImage);
            } catch (Exception | OutOfMemoryError e) {
                toast("Não consegui abrir a imagem: " + e.getMessage());
            }
        });
    }

    private String displayName(Uri uri) {
        try (Cursor c = getContentResolver().query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                String n = c.getString(0);
                if (n != null) return n;
            }
        } catch (Exception ignored) { }
        return "imagem";
    }

    private void pushImage() {
        if (imgBytes == null || !pageReady) return;
        js("window.loadSharedUrl && window.loadSharedUrl("
                + JSONObject.quote(BASE + "__shared?t=" + System.currentTimeMillis()) + ","
                + JSONObject.quote(imgName) + "," + imgOrigW + "," + imgOrigH + ")");
    }

    private void js(String code) {
        runOnUiThread(() -> { if (web != null) web.evaluateJavascript(code, null); });
    }

    // ---------- Seletor de arquivo (<input type=file>, fallback) ----------
    private class Chrome extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (fileCallback != null) fileCallback.onReceiveValue(null);
            fileCallback = callback;
            try {
                launchPicker(REQ_FILE_CHOOSER);
            } catch (ActivityNotFoundException e) {
                fileCallback = null;
                return false;
            }
            return true;
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        Uri uri = (resultCode == RESULT_OK && data != null) ? data.getData() : null;
        if (requestCode == REQ_NATIVE_PICK) {
            if (uri != null) prepareImage(uri);
        } else if (requestCode == REQ_FILE_CHOOSER && fileCallback != null) {
            fileCallback.onReceiveValue(uri == null ? null : new Uri[]{uri});
            fileCallback = null;
        }
    }

    // ---------- Servidor local dos assets ----------
    private class LocalClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (!HOST.equals(u.getHost())) return null;
            String path = u.getPath() == null ? "" : u.getPath().replaceFirst("^/", "");
            try {
                if (path.equals("__shared")) {
                    byte[] b = imgBytes;
                    return b == null ? notFound() : ok(imgMime, new ByteArrayInputStream(b));
                }
                if (path.isEmpty()) path = "index.html";
                if (path.contains("..")) return notFound();
                return ok(mimeFor(path), getAssets().open(path));
            } catch (IOException e) {
                return notFound();
            }
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
            Uri u = req.getUrl();
            if (HOST.equals(u.getHost())) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, u));
            } catch (ActivityNotFoundException ignored) { }
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            pageReady = true;
            pushImage();
        }

        /** O renderizador morreu (geralmente falta de memória): recria em vez de fechar o app. */
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != web) return true;
            crashes++;
            setKeepAwake(false);
            web = null;
            view.destroy();
            if (crashes > 3) {
                toast("Memória insuficiente. Feche outros apps e reabra o Fold 8 Wallpapers.");
                finish();
                return true;
            }
            createWebView();
            Toast.makeText(MainActivity.this,
                    "Faltou memória e o app foi recuperado. Tente “IA rápida” ou gere uma tela por vez.",
                    Toast.LENGTH_LONG).show();
            return true;
        }
    }

    private static WebResourceResponse ok(String mime, InputStream in) {
        Map<String, String> h = new HashMap<>();
        h.put("Access-Control-Allow-Origin", "*");
        h.put("Cache-Control", "no-cache");
        return new WebResourceResponse(mime, null, 200, "OK", h, in);
    }

    private static WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), null);
    }

    private static String mimeFor(String path) {
        String p = path.toLowerCase();
        if (p.endsWith(".html")) return "text/html";
        if (p.endsWith(".js")) return "application/javascript";
        if (p.endsWith(".css")) return "text/css";
        if (p.endsWith(".json")) return "application/json";
        if (p.endsWith(".bin")) return "application/octet-stream";
        if (p.endsWith(".svg")) return "image/svg+xml";
        String ext = MimeTypeMap.getFileExtensionFromUrl(p);
        String m = ext == null ? null : MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return m == null ? "application/octet-stream" : m;
    }

    private void setKeepAwake(boolean on) {
        runOnUiThread(() -> {
            if (on) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        });
    }

    // ---------- Ponte JS → nativo ----------
    private class Bridge {
        /** Abre o seletor de fotos; a imagem volta reduzida via loadSharedUrl. */
        @JavascriptInterface
        public void pickImage() {
            runOnUiThread(() -> {
                try {
                    launchPicker(REQ_NATIVE_PICK);
                } catch (ActivityNotFoundException e) {
                    toast("Nenhum app de galeria encontrado");
                }
            });
        }

        /** Mantém a tela ligada durante a geração (evita o sistema pausar o app). */
        @JavascriptInterface
        public void keepAwake(boolean on) {
            setKeepAwake(on);
        }

        /** Salva a imagem em Imagens/Fold8Wallpapers. */
        @JavascriptInterface
        public boolean saveImage(String name, String mime, String base64) {
            Uri uri = writeToGallery(name, mime, base64);
            if (uri != null) toast("Salvo em Imagens/Fold8Wallpapers");
            return uri != null;
        }

        /** Salva e abre o seletor do sistema "Definir como" (papel de parede). */
        @JavascriptInterface
        public boolean setWallpaper(String name, String mime, String base64) {
            Uri uri = writeToGallery(name, mime, base64);
            if (uri == null) return false;
            runOnUiThread(() -> {
                Intent i = new Intent(Intent.ACTION_ATTACH_DATA);
                i.setDataAndType(uri, mime);
                i.putExtra("mimeType", mime);
                i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                try {
                    startActivity(Intent.createChooser(i, "Definir como papel de parede"));
                } catch (ActivityNotFoundException e) {
                    toast("Nenhum app de papel de parede encontrado");
                }
            });
            return true;
        }
    }

    private Uri writeToGallery(String name, String mime, String base64) {
        ContentResolver cr = getContentResolver();
        ContentValues v = new ContentValues();
        v.put(MediaStore.Images.Media.DISPLAY_NAME, name);
        v.put(MediaStore.Images.Media.MIME_TYPE, mime);
        v.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Fold8Wallpapers");
        v.put(MediaStore.Images.Media.IS_PENDING, 1);
        Uri uri = cr.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, v);
        if (uri == null) return null;
        try (OutputStream out = cr.openOutputStream(uri)) {
            if (out == null) throw new IOException("sem stream");
            out.write(Base64.decode(base64, Base64.DEFAULT));
        } catch (IOException | IllegalArgumentException | OutOfMemoryError e) {
            cr.delete(uri, null, null);
            toast("Erro ao salvar: " + e.getMessage());
            return null;
        }
        v.clear();
        v.put(MediaStore.Images.Media.IS_PENDING, 0);
        cr.update(uri, v, null, null);
        return uri;
    }

    private void toast(String msg) {
        runOnUiThread(() -> Toast.makeText(this, msg, Toast.LENGTH_SHORT).show());
    }

    @Override
    protected void onDestroy() {
        io.shutdownNow();
        if (web != null) {
            web.removeJavascriptInterface("AndroidBridge");
            web.destroy();
        }
        super.onDestroy();
    }
}
