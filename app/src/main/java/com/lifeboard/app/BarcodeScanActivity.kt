package com.lifeboard.app

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.SystemClock
import android.view.Gravity
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import com.google.zxing.ResultPoint
import com.journeyapps.barcodescanner.BarcodeCallback
import com.journeyapps.barcodescanner.BarcodeResult
import com.journeyapps.barcodescanner.CaptureManager
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/**
 * 扫码界面（QCBookLog M1）。
 *
 * ## 为什么自绘而不直接用库的 CaptureActivity
 *
 * 库自带的界面是一次性扫描：命中即关闭。图书入库需要「连续扫一摞书」，
 * 所以这里用 [DecoratedBarcodeView] + [CaptureManager] 自己搭：
 * 预览与解码仍由库负责，我们只加手电筒、连续计数与完成按钮。
 *
 * ## 结果契约
 *
 * | resultCode | 含义 | extra |
 * |---|---|---|
 * | RESULT_OK | 扫到了 | [EXTRA_RESULT] 条码内容 |
 * | RESULT_CANCELED | 用户取消 / 返回键 | 无 |
 * | RESULT_ERROR | 失败 | [EXTRA_ERROR_CODE] 见 `BarcodeScanException` 常量 |
 *
 * 取消与失败严格分开，调用方才不会把「权限被拒」误报成「用户取消」。
 */
class BarcodeScanActivity : ComponentActivity() {

    companion object {
        const val EXTRA_CONTINUOUS = "barcode.continuous"
        const val EXTRA_RESULT = "barcode.result"
        const val EXTRA_ERROR_CODE = "barcode.errorCode"

        /** 失败；具体原因在 [EXTRA_ERROR_CODE] */
        const val RESULT_ERROR = Activity.RESULT_FIRST_USER + 1
    }

    private lateinit var barcodeView: DecoratedBarcodeView
    private lateinit var captureManager: CaptureManager
    private lateinit var statusText: TextView
    private lateinit var doneButton: Button

    private var continuous = false
    private var torchOn = false
    private var lastCode: String? = null
    private var scannedCount = 0

    /** 权限申请是异步的，回来时 onCreate 的局部参数已经不在了 */
    private var savedState: Bundle? = null

    /** 同一本书在镜头前停留会被连续回调，1.2 秒内同值只算一次 */
    private var lastHitAt = 0L
    private var lastHitCode: String? = null

    /** 相机权限被拒后不再启动预览，直接带着错误码结束 */
    private val requestCamera = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            startPreview()
        } else {
            finishWithError(PERMISSION_DENIED)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        savedState = savedInstanceState
        continuous = intent.getBooleanExtra(EXTRA_CONTINUOUS, false)

        barcodeView = DecoratedBarcodeView(this)
        captureManager = CaptureManager(this, barcodeView)

        setContentView(buildLayout())

        if (hasCameraPermission()) {
            startPreview()
        } else {
            requestCamera.launch(Manifest.permission.CAMERA)
        }
    }

    private fun buildLayout(): FrameLayout {
        val root = FrameLayout(this)
        root.addView(
            barcodeView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        // 顶部：手电筒；底部：状态 + 连续模式的「完成」
        val bottom = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER
        }
        statusText = TextView(this).apply {
            text = if (continuous) "连续扫码：对准条码，可连续扫多本" else "对准条码自动识别"
            setTextColor(0xFFFFFFFF.toInt())
            textSize = 14f
        }
        bottom.addView(statusText)

        if (continuous) {
            doneButton = Button(this).apply {
                text = "完成"
                setOnClickListener { finishWithCode(lastCode) }
            }
            bottom.addView(doneButton)
        }

        val bottomParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
            bottomMargin = 96
        }
        root.addView(bottom, bottomParams)

        val torch = Button(this).apply {
            text = "手电筒"
            setOnClickListener { toggleTorch() }
        }
        val torchParams = FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.WRAP_CONTENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply {
            gravity = Gravity.TOP or Gravity.END
            topMargin = 48
            rightMargin = 24
        }
        root.addView(torch, torchParams)
        return root
    }

    private fun startPreview() {
        runCatching {
            if (continuous) {
                barcodeView.decodeContinuous(callback)
            } else {
                barcodeView.decodeSingle(callback)
            }
            captureManager.initializeFromIntent(intent, savedState)
        }.onFailure {
            finishWithError(CAMERA_UNAVAILABLE)
        }
    }

    private val callback = object : BarcodeCallback {
        override fun barcodeResult(result: BarcodeResult?) {
            val code = result?.text?.trim().orEmpty()
            if (code.isEmpty()) return

            val now = SystemClock.elapsedRealtime()
            if (code == lastHitCode && now - lastHitAt < 1200) return
            lastHitCode = code
            lastHitAt = now
            lastCode = code
            scannedCount += 1

            if (!continuous) {
                finishWithCode(code)
                return
            }
            statusText.text = "已扫 $scannedCount 本，最后：$code"
        }

        override fun possibleResultPoints(resultPoints: MutableList<ResultPoint>?) = Unit
    }

    private fun toggleTorch() {
        torchOn = !torchOn
        if (torchOn) barcodeView.setTorchOn() else barcodeView.setTorchOff()
    }

    private fun finishWithCode(code: String?) {
        if (code.isNullOrBlank()) {
            setResult(Activity.RESULT_CANCELED)
        } else {
            setResult(
                Activity.RESULT_OK,
                Intent().putExtra(EXTRA_RESULT, code),
            )
        }
        finish()
    }

    private fun finishWithError(code: String) {
        setResult(
            RESULT_ERROR,
            Intent().putExtra(EXTRA_ERROR_CODE, code),
        )
        finish()
    }

    private fun hasCameraPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED

    override fun onResume() {
        super.onResume()
        if (hasCameraPermission()) captureManager.onResume()
    }

    override fun onPause() {
        captureManager.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        captureManager.onDestroy()
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        captureManager.onSaveInstanceState(outState)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        captureManager.onRequestPermissionsResult(requestCode, permissions, grantResults)
    }
}

/** 与 `BarcodeScanException` 的 code 保持一致；宿主侧不再新增一份字符串常量 */
private const val PERMISSION_DENIED = "PERMISSION_DENIED"
private const val CAMERA_UNAVAILABLE = "CAMERA_UNAVAILABLE"
