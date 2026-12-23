package com.ambient.canvas.overlay;

import static org.junit.Assert.assertTrue;

import android.content.Context;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Instrumented test, which will execute on an Android device.
 *
 * AND-05: this asserted "com.getcapacitor.app" while the module namespace is
 * "com.ambient.canvas.overlay", so it failed on every run. It also lived in the
 * stale com.getcapacitor.myapp package left over from the Capacitor template.
 */
@RunWith(AndroidJUnit4.class)
public class ExampleInstrumentedTest {

    @Test
    public void useAppContext() {
        Context appContext = InstrumentationRegistry.getInstrumentation().getTargetContext();
        // Debug builds carry the ".debug" applicationIdSuffix; nothing else may
        // differ. L52: the old template copy of this test in
        // com.getcapacitor.myapp, which still expected "com.getcapacitor.app",
        // has been deleted.
        String pkg = appContext.getPackageName();
        assertTrue(
            "unexpected package " + pkg,
            pkg.equals("com.ambient.canvas.overlay") || pkg.equals("com.ambient.canvas.overlay.debug"));
    }
}
