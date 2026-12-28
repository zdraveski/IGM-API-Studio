(function () {
  try {
    var saved = localStorage.getItem('api-studio-theme');
    if (saved === 'daylight') {
      document.documentElement.dataset.theme = 'daylight';
      var meta = document.querySelector('meta[name="color-scheme"]');
      if (meta) meta.setAttribute('content', 'light');
    }
  } catch (_e) {}
})();
