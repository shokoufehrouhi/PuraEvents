const { withAndroidManifest } = require('expo/config-plugins');

// Tablets decode bigger bitmaps (the Today photo, hero cards, the widget
// render), and low-RAM devices crashed with java.lang.OutOfMemoryError on
// the main thread. largeHeap raises the per-app Java heap limit.
module.exports = function withLargeHeap(config) {
  return withAndroidManifest(config, (config) => {
    config.modResults.manifest.application[0].$['android:largeHeap'] = 'true';
    return config;
  });
};
