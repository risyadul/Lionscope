package io.github.risyadul.lionscope.sample

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Bundle
import android.util.Log
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import coil.ImageLoader
import coil.request.CachePolicy
import coil.request.ImageRequest
import com.bumptech.glide.Glide
import com.bumptech.glide.load.engine.DiskCacheStrategy
import java.io.File
import java.io.FileOutputStream

/**
 * Minimal offline demo exercising all three semantic hook categories from ADR 0005 (#82):
 * 1. Layout inflation (`Activity.setContentView` + `LayoutInflater.inflate`).
 * 2. SupportSQLite execution (Room `ShopDatabase` query + statement writes).
 * 3. Image loading (Glide 4.x and Coil 2.x decoding a synthetic local PNG with caches disabled).
 */
class SemanticSpansActivity : AppCompatActivity() {

    private var coilLoader: ImageLoader? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_semantic_spans)

        val container = findViewById<LinearLayout>(R.id.semantic_container)
        val status = findViewById<TextView>(R.id.semantic_status)
        val glideView = findViewById<ImageView>(R.id.glide_image)
        val coilView = findViewById<ImageView>(R.id.coil_image)

        // Trigger explicit LayoutInflater.inflate calls.
        repeat(4) {
            val card = layoutInflater.inflate(R.layout.view_dashboard_card, container, false)
            container.addView(card)
        }

        // Trigger SupportSQLite execution on a background thread (statement + query).
        Thread({
            val db = StorageDemo.shop(this)
            val writable = db.openHelper.writableDatabase
            val sum = writable.compileStatement(
                "WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 50000) " +
                    "SELECT sum(x) FROM cnt",
            ).use { stmt ->
                stmt.simpleQueryForLong()
            }
            val rows = db.items().all()
            val updated = db.items().rename(1, "Apples")
            Log.i(TAG, "sqlite done sum=$sum rows=${rows.size} updated=$updated")
            runOnUiThread {
                status.text = "SQLite rows=${rows.size}, Glide+Coil loading..."
            }
        }, "sample-semantic-db").start()

        // Generate a synthetic local PNG and load it via both Glide and Coil (no network needed).
        Thread({
            val pngFile = ensureSyntheticPng()
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                Glide.with(this)
                    .load(pngFile)
                    .skipMemoryCache(true)
                    .diskCacheStrategy(DiskCacheStrategy.NONE)
                    .into(glideView)

                val loader = ImageLoader.Builder(applicationContext).build()
                coilLoader = loader
                val request = ImageRequest.Builder(this)
                    .data(pngFile)
                    .size(200, 200)
                    .memoryCachePolicy(CachePolicy.DISABLED)
                    .diskCachePolicy(CachePolicy.DISABLED)
                    .target(coilView)
                    .build()
                loader.enqueue(request)
                Log.i(TAG, "image loads enqueued: ${pngFile.name}")
            }
        }, "sample-semantic-img").start()
    }

    override fun onDestroy() {
        coilLoader?.shutdown()
        coilLoader = null
        super.onDestroy()
    }

    private fun ensureSyntheticPng(): File {
        val file = File(cacheDir, "semantic_fixture.png")
        if (file.isFile && file.length() > 0L) return file
        val bitmap = Bitmap.createBitmap(512, 512, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val paint = Paint().apply { isAntiAlias = true }
        for (i in 0 until 16) {
            paint.color = Color.rgb((i * 15) % 255, (255 - i * 12) % 255, (80 + i * 10) % 255)
            canvas.drawRect(0f, i * 32f, 512f, (i + 1) * 32f, paint)
        }
        FileOutputStream(file).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        bitmap.recycle()
        return file
    }

    companion object {
        private const val TAG = "LionscopeSemanticDemo"
    }
}
