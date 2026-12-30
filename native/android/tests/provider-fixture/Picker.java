package lan.nearcast.fixture.getcontent;

import android.app.Activity;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Bundle;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;

/** Test-only GET_CONTENT target. The one synthetic movie is stored uncompressed in this APK. */
public final class Picker extends Activity {
    private static final String PIPE = "pipe";
    private static final String FILE = "file";
    private static final String TYPE = "video/mp4";

    private static String movie(Context context) {
        return context.getApplicationInfo().loadLabel(context.getPackageManager()) + ".mp4";
    }

    private static Uri source(Context context, String kind) {
        return new Uri.Builder().scheme("content").authority(context.getPackageName())
            .appendPath(kind).appendPath(movie(context)).build();
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Intent request = getIntent();
        if (!Intent.ACTION_GET_CONTENT.equals(request.getAction()) ||
            !request.hasCategory(Intent.CATEGORY_OPENABLE) || !"video/*".equals(request.getType())) {
            finish();
            return;
        }
        LinearLayout choices = new LinearLayout(this);
        choices.setOrientation(LinearLayout.VERTICAL);
        choices.setGravity(Gravity.CENTER);
        // A generic failure to obtain a URI cannot pass the rejection test. Only a
        // successful provider open enables the second choice, even across restarts.
        boolean opened = getSharedPreferences("qa", MODE_PRIVATE).getBoolean(PIPE, false);
        for (String kind : new String[]{PIPE, FILE}) {
            Button button = new Button(this);
            button.setAllCaps(false);
            button.setText("QA " + kind);
            button.setEnabled(kind.equals(PIPE) || opened);
            button.setOnClickListener(v -> {
                Uri uri = source(this, kind);
                setResult(RESULT_OK, new Intent().setDataAndType(uri, TYPE)
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION));
                finish();
            });
            choices.addView(button);
        }
        setContentView(choices);
    }

    public static final class Video extends ContentProvider {
        @Override public boolean onCreate() { return true; }

        private boolean accepts(Uri uri) {
            return source(getContext(), PIPE).equals(uri) || source(getContext(), FILE).equals(uri);
        }

        @Override public String getType(Uri uri) { return accepts(uri) ? TYPE : null; }

        @Override public Cursor query(Uri uri, String[] projection, String selection,
                String[] args, String order) {
            if (!accepts(uri)) return null;
            String[] columns = projection != null ? projection :
                new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
            MatrixCursor cursor = new MatrixCursor(columns, 1);
            String name = movie(getContext());
            try (AssetFileDescriptor asset = getContext().getAssets().openFd(name)) {
                MatrixCursor.RowBuilder row = cursor.newRow();
                for (String column : columns) {
                    if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add(name);
                    else if (OpenableColumns.SIZE.equals(column)) row.add(asset.getLength());
                    else row.add(null);
                }
                return cursor;
            } catch (IOException missing) {
                cursor.close();
                return null;
            }
        }

        @Override public AssetFileDescriptor openAssetFile(Uri uri, String mode)
                throws FileNotFoundException {
            if (!accepts(uri) || !"r".equals(mode)) throw new FileNotFoundException();
            Context context = getContext();
            String name = movie(context);
            try {
                // The MP4 starts at a non-zero offset in the APK. Both sources
                // declare the same known length. Only the first supports pread.
                if (source(context, FILE).equals(uri)) return context.getAssets().openFd(name);
                long length;
                try (AssetFileDescriptor asset = context.getAssets().openFd(name)) {
                    length = asset.getLength();
                }
                ParcelFileDescriptor pipe = openPipeHelper(uri, TYPE, null, name,
                    (output, unusedUri, type, options, file) -> {
                        try (OutputStream out = new ParcelFileDescriptor.AutoCloseOutputStream(output);
                             InputStream in = context.getAssets().open(file)) {
                            byte[] buffer = new byte[8192];
                            int count;
                            while ((count = in.read(buffer)) != -1) out.write(buffer, 0, count);
                        } catch (IOException expected) {
                            // The client rejects an unseekable descriptor and closes the reader.
                        }
                    });
                context.getSharedPreferences("qa", MODE_PRIVATE).edit().putBoolean(PIPE, true).apply();
                return new AssetFileDescriptor(pipe, 0, length);
            } catch (IOException failed) {
                throw new FileNotFoundException();
            }
        }

        @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
        @Override public int delete(Uri uri, String selection, String[] args) {
            throw new UnsupportedOperationException();
        }
        @Override public int update(Uri uri, ContentValues values, String selection, String[] args) {
            throw new UnsupportedOperationException();
        }
    }
}
