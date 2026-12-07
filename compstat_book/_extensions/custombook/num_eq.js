window.MathJax = {
  tex: {
    tags: 'all',  // 1. Force numbering ON immediately
    packages: {'[+]': ['tagformat']} // 2. Request the formatting package
  },
  loader: {
    load: ['[tex]/tagformat'] // 3. Load the package
  },
  startup: {
    ready: () => {
      // 4. Safely configure the chapter prefix logic
      const tex = MathJax.config.tex;
      tex.tagformat = {
        number: function (n) {
          // Find the section number in the HTML
          var section = document.querySelector('.header-section-number');
          // Extract the main chapter number (e.g., "2" from "2.1")
          var block = section ? section.textContent.split('.')[0] : '';
          // Return "2.1" if chapter exists, otherwise just "1"
          return block ? block + '.' + n : n;
        }
      };
      // 5. Run MathJax startup
      MathJax.startup.defaultReady();
      // 6. After the first typeset, an inline formula wider than its paragraph is
      //    marked .math-wide: bookstyles.css puts it on a line of its own that
      //    scrolls, so it does not widen the page on a phone. Checked again when the
      //    window or the text column changes size (text size, page width, web fonts).
      MathJax.startup.promise.then(() => {
        const mark = () => document.querySelectorAll('#quarto-document-content .math.inline').forEach(s => {
          const m = s.querySelector('mjx-math');
          const block = s.parentElement && s.parentElement.closest('p, li, dd, td, th, blockquote, div');
          if (!m || !block) return;
          const cs = getComputedStyle(block);
          const room = block.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
          s.classList.toggle('math-wide', m.getBoundingClientRect().width > room + 1);
        });
        mark();
        let timer;
        const later = () => { clearTimeout(timer); timer = setTimeout(mark, 150); };
        window.addEventListener('resize', later);
        const content = document.getElementById('quarto-document-content');
        if (content && window.ResizeObserver) new ResizeObserver(later).observe(content);
        if (document.fonts) {
          document.fonts.ready.then(later);
          document.fonts.addEventListener('loadingdone', later);
        }
      });
    }
  }
};