package org.cef.browser;

import java.awt.Component;
import java.awt.Cursor;
import java.awt.Graphics;
import java.awt.Point;
import java.awt.Rectangle;
import java.awt.event.ComponentAdapter;
import java.awt.event.ComponentEvent;
import java.awt.event.FocusAdapter;
import java.awt.event.FocusEvent;
import java.awt.event.KeyAdapter;
import java.awt.event.KeyEvent;
import java.awt.event.MouseAdapter;
import java.awt.event.MouseEvent;
import java.awt.event.MouseMotionAdapter;
import java.awt.event.MouseWheelEvent;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferInt;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.IntBuffer;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.function.Consumer;

import javax.swing.JPanel;

import org.cef.CefBrowserSettings;
import org.cef.CefClient;
import org.cef.browser.CefRequestContext;
import org.cef.callback.CefDragData;
import org.cef.handler.CefClientHandler;
import org.cef.handler.CefRenderHandler;
import org.cef.handler.CefScreenInfo;

/**
 * 离屏渲染（OSR）浏览器：CEF 把画面画到 BufferedImage，再贴到 Swing 组件上。
 *
 * <h2>为什么是本仓库自己实现，而不是用 JCEF 自带的 CefBrowserOsr</h2>
 *
 * 自带实现把画面画到 JOGL 的 GLCanvas 上。本机（远程桌面 + 10bit 色深显示器）在
 * GLCanvas.addNotify 阶段直接抛
 * {@code GLException: Unable to determine GraphicsConfiguration}，Web 壳整个回落
 * Compose 壳。为贴一张图引入 OpenGL 本来也不划算，所以这里自己实现渲染与输入转发。
 *
 * <h2>为什么用 Java 且放在 org.cef.browser 包</h2>
 *
 * JCEF 唯一能自定义渲染的基类 CefBrowser_N 是包级私有（javap 确认），Kotlin 不允许
 * 跨编译单元访问 Java 包级私有类，只有 javac 在同一个包名下可以继承。类路径下这会与
 * jcef-api 形成 split package，属已知取舍；对外只暴露 create(...) 返回 CefBrowser。
 *
 * <h2>为什么需要离屏</h2>
 *
 * 窗口化模式下 CEF 会创建原生子窗口。本机实测该子窗口收不到鼠标消息（AWT 与页面都
 * 拿不到事件），表现为「页面能渲染但点任何地方都没反应」。离屏模式没有原生子窗口，
 * 鼠标/键盘先到 Swing，再由本类转成 CEF 的输入事件。
 */
public final class ImageOsrBrowsers {

    private ImageOsrBrowsers() {
    }

    /**
     * 创建一个离屏浏览器；调用方把它当作普通 CefBrowser 使用即可。
     *
     * 离屏渲染的帧率由 [CefBrowserSettings.windowless_frame_rate] 控制，CEF 默认只有
     * 30fps，页面里的过渡与拖拽动画会被截成 30 帧。这里提到 60，与常见显示器对齐。
     */
    public static CefBrowser create(CefClient client, String url) {
        CefBrowserSettings settings = new CefBrowserSettings();
        settings.windowless_frame_rate = 60;
        return new ImageOsrBrowser(client, url, settings);
    }

    /** 具体实现：继承包级私有的 CefBrowser_N，自己实现渲染与输入 */
    private static final class ImageOsrBrowser extends CefBrowser_N implements CefRenderHandler {

        /** 主画面（设备像素，宽高 = 逻辑尺寸 × 屏幕缩放，因此高 DPI 下依然清晰） */
        private volatile BufferedImage frameImage;
        /** 弹出层（select 下拉等）单独一张图，位置由 popupRect 给出 */
        private volatile BufferedImage popupImage;
        private volatile Rectangle popupRect;

        private final CopyOnWriteArrayList<Consumer<CefPaintEvent>> paintListeners =
                new CopyOnWriteArrayList<>();
        private boolean created;

        private final JPanel component = new JPanel() {
            @Override
            protected void paintComponent(Graphics g) {
                super.paintComponent(g);
                BufferedImage frame = frameImage;
                if (frame != null) {
                    // 尺寸一致时走不缩放的 3 参重载：高 DPI 下每帧都做一次缩放很贵
                    if (frame.getWidth() == getWidth() && frame.getHeight() == getHeight()) {
                        g.drawImage(frame, 0, 0, null);
                    } else {
                        g.drawImage(frame, 0, 0, getWidth(), getHeight(), null);
                    }
                }
                BufferedImage popup = popupImage;
                Rectangle rect = popupRect;
                if (popup != null && rect != null) {
                    g.drawImage(popup, rect.x, rect.y, rect.width, rect.height, null);
                }
            }

            @Override
            public void addNotify() {
                super.addNotify();
                // 等组件进入可显示层级再建浏览器：CEF 需要拿到屏幕坐标
                createIfNeeded();
            }
        };

        ImageOsrBrowser(CefClient client, String url, CefBrowserSettings settings) {
            super(client, url, null, null, null, settings);
            component.setOpaque(true);
            component.setFocusable(true);
            component.setBackground(java.awt.Color.WHITE);
            component.addMouseListener(new MouseAdapter() {
                @Override
                public void mousePressed(MouseEvent e) {
                    sendMouseEvent(e);
                }

                @Override
                public void mouseReleased(MouseEvent e) {
                    sendMouseEvent(e);
                }

                @Override
                public void mouseEntered(MouseEvent e) {
                    sendMouseEvent(e);
                }

                @Override
                public void mouseExited(MouseEvent e) {
                    sendMouseEvent(e);
                }
            });
            component.addMouseMotionListener(new MouseMotionAdapter() {
                @Override
                public void mouseMoved(MouseEvent e) {
                    sendMouseEvent(e);
                }

                @Override
                public void mouseDragged(MouseEvent e) {
                    sendMouseEvent(e);
                }
            });
            component.addMouseWheelListener(new java.awt.event.MouseWheelListener() {
                @Override
                public void mouseWheelMoved(MouseWheelEvent e) {
                    sendMouseWheelEvent(e);
                }
            });
            component.addKeyListener(new KeyAdapter() {
                @Override
                public void keyTyped(KeyEvent e) {
                    sendKeyEvent(e);
                }

                @Override
                public void keyPressed(KeyEvent e) {
                    sendKeyEvent(e);
                }

                @Override
                public void keyReleased(KeyEvent e) {
                    sendKeyEvent(e);
                }
            });
            component.addFocusListener(new FocusAdapter() {
                @Override
                public void focusGained(FocusEvent e) {
                    setFocus(true);
                }

                @Override
                public void focusLost(FocusEvent e) {
                    setFocus(false);
                }
            });
            component.addComponentListener(new ComponentAdapter() {
                @Override
                public void componentResized(ComponentEvent e) {
                    // 尺寸变化必须同步给 CEF，否则画面与命中区域会错位
                    if (created) {
                        wasResized(component.getWidth(), component.getHeight());
                    }
                }
            });
        }

        @Override
        public void createImmediately() {
            createIfNeeded();
        }

        private void createIfNeeded() {
            if (created) {
                return;
            }
            created = true;
            // 第 4 个参数是「离屏渲染」，第 5 个才是「透明」。
            // 顺序反了就变成「窗口化 + 窗口句柄 0」：浏览器能建出来，但收不到
            // 一次导航、也不产生任何一帧（实测 page 目标的 url 永远是空串）
            createBrowser((CefClientHandler) getClient(), 0L, getUrl(), true, false, null, null);
            if (component.getWidth() > 0 && component.getHeight() > 0) {
                wasResized(component.getWidth(), component.getHeight());
            }
        }

        @Override
        public Component getUIComponent() {
            return component;
        }

        @Override
        public CefRenderHandler getRenderHandler() {
            return this;
        }

        /** DevTools 窗口同样用离屏实现（本壳不打开 DevTools，仅满足抽象方法） */
        @Override
        protected CefBrowser_N createDevToolsBrowser(CefClient client, String url,
                CefRequestContext context, CefBrowser_N parent, Point inspectAt) {
            return new ImageOsrBrowser(client, url, null);
        }

        /** 截图：直接给最近一帧，足够用于自检与调试 */
        @Override
        public java.util.concurrent.CompletableFuture<BufferedImage> createScreenshot(boolean fromSurface) {
            return java.util.concurrent.CompletableFuture.completedFuture(frameImage);
        }

        // ───────────── CefRenderHandler ─────────────

        @Override
        public Rectangle getViewRect(CefBrowser browser) {
            return new Rectangle(0, 0, Math.max(component.getWidth(), 1),
                    Math.max(component.getHeight(), 1));
        }

        @Override
        public boolean getScreenInfo(CefBrowser browser, CefScreenInfo screenInfo) {
            double scale = componentScale();
            Rectangle rect = getViewRect(browser);
            java.awt.GraphicsConfiguration gc = component.getGraphicsConfiguration();
            Rectangle screen = gc != null ? gc.getBounds() : rect;
            // device_scale_factor 报 AWT 的缩放：CEF 按它放大渲染缓冲，画面才清晰
            screenInfo.Set(scale, 32, 8, false, rect, screen);
            return true;
        }

        @Override
        public Point getScreenPoint(CefBrowser browser, Point viewPoint) {
            Point origin = component.getLocationOnScreen();
            if (origin == null) {
                return viewPoint;
            }
            return new Point(origin.x + viewPoint.x, origin.y + viewPoint.y);
        }

        @Override
        public void onPopupShow(CefBrowser browser, boolean show) {
            if (!show) {
                popupRect = null;
                popupImage = null;
                component.repaint();
            }
        }

        @Override
        public void onPopupSize(CefBrowser browser, Rectangle size) {
            popupRect = size;
        }

        @Override
        public void onPaint(CefBrowser browser, boolean popup, Rectangle[] dirtyRects,
                ByteBuffer buffer, int width, int height) {
            if (width <= 0 || height <= 0) {
                return;
            }
            BufferedImage image = ensureImage(popup ? popupImage : frameImage, width, height);
            if (popup) {
                popupImage = image;
            } else {
                frameImage = image;
            }
            copyBgra(buffer, image, width, height, dirtyRects);
            CefPaintEvent event = new CefPaintEvent(browser, popup, dirtyRects, buffer, width, height);
            for (Consumer<CefPaintEvent> listener : paintListeners) {
                listener.accept(event);
            }
            component.repaint();
        }

        @Override
        public void addOnPaintListener(Consumer<CefPaintEvent> listener) {
            if (!paintListeners.contains(listener)) {
                paintListeners.add(listener);
            }
        }

        @Override
        public void setOnPaintListener(Consumer<CefPaintEvent> listener) {
            paintListeners.clear();
            paintListeners.add(listener);
        }

        @Override
        public void removeOnPaintListener(Consumer<CefPaintEvent> listener) {
            paintListeners.remove(listener);
        }

        @Override
        public boolean onCursorChange(CefBrowser browser, int cursorType) {
            // CEF：CT_HAND = 2、CT_IBEAM = 3，其余先用默认箭头
            Cursor cursor;
            switch (cursorType) {
                case 2:
                    cursor = Cursor.getPredefinedCursor(Cursor.HAND_CURSOR);
                    break;
                case 3:
                    cursor = Cursor.getPredefinedCursor(Cursor.TEXT_CURSOR);
                    break;
                default:
                    cursor = Cursor.getDefaultCursor();
            }
            component.setCursor(cursor);
            return true;
        }

        @Override
        public boolean startDragging(CefBrowser browser, CefDragData dragData, int mask, int x, int y) {
            return false;
        }

        @Override
        public void updateDragCursor(CefBrowser browser, int operation) {
        }

        // ───────────── 内部工具 ─────────────

        private double componentScale() {
            java.awt.GraphicsConfiguration gc = component.getGraphicsConfiguration();
            if (gc == null) {
                return 1.0;
            }
            double scale = gc.getDefaultTransform().getScaleX();
            return Double.isFinite(scale) && scale > 0.0 ? scale : 1.0;
        }

        private static BufferedImage ensureImage(BufferedImage existing, int width, int height) {
            if (existing != null && existing.getWidth() == width && existing.getHeight() == height) {
                return existing;
            }
            return new BufferedImage(width, height, BufferedImage.TYPE_INT_ARGB);
        }

        /**
         * 把 CEF 的 BGRA 缓冲区写进 BufferedImage。
         *
         * CEF 给的是 BGRA 字节序（内存里依次是 B、G、R、A）。按小端把 4 个字节合成
         * 一个 int，得到的正好是 ARGB（A 在高字节），直接写进 TYPE_INT_ARGB 即可。
         *
         * 两处优化，都是为了拖动/滚动这类连续动画不掉帧：
         * - 只写 [dirtyRects] 覆盖的行，不再整窗重拷（CEF 本来就会告诉哪里变了）；
         * - 直接写 raster 的 int 数组，避开 `setRGB` 的逐像素慢路径，
         *   也不再每帧 `new int[width * height]`。
         */
        private static void copyBgra(ByteBuffer buffer, BufferedImage image, int width, int height,
                Rectangle[] dirtyRects) {
            IntBuffer src = buffer.duplicate()
                    .order(ByteOrder.LITTLE_ENDIAN)
                    .asIntBuffer();
            int[] dst = ((DataBufferInt) image.getRaster().getDataBuffer()).getData();
            if (dirtyRects == null || dirtyRects.length == 0) {
                src.get(dst, 0, Math.min(width * height, dst.length));
                return;
            }
            for (Rectangle rect : dirtyRects) {
                int x = Math.max(0, rect.x);
                int y = Math.max(0, rect.y);
                int right = Math.min(width, rect.x + rect.width);
                int bottom = Math.min(height, rect.y + rect.height);
                int w = right - x;
                if (w <= 0 || bottom <= y) {
                    continue;
                }
                for (int row = y; row < bottom; row++) {
                    int index = row * width + x;
                    src.get(index, dst, index, w);
                }
            }
        }
    }
}
