package io.github.risyadul.lionscope.sample.compat

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * Sample-app bytecode fixtures exercised only when `-PsampleCompatPlugins` is enabled.
 * Never invoked against external network endpoints.
 */
object CompatSampleNetworkFixtures {
    fun openUrlConnection(urlText: String): HttpURLConnection {
        val url = URL(urlText)
        return url.openConnection() as HttpURLConnection
    }

    fun openUrlStream(urlText: String): InputStream {
        val url = URL(urlText)
        return url.openStream()
    }

    fun executeOkHttp(urlText: String): Int {
        val client = OkHttpClient.Builder().build()
        val request = Request.Builder().url(urlText).build()
        client.newCall(request).execute().use { response ->
            return response.code
        }
    }

    fun executeSqlite(context: Context): Int {
        val helper = object : SQLiteOpenHelper(context, "compat_sample.db", null, 1) {
            override fun onCreate(db: SQLiteDatabase) {
                db.execSQL("CREATE TABLE compat_items(id INTEGER PRIMARY KEY)")
            }

            override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
        }
        val db = helper.readableDatabase
        db.rawQuery("SELECT 1", null).use { cursor ->
            return cursor.count
        }
    }
}
