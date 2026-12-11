/* Oswald's Diary link forwarder.
   Works for oswaldsdiary.com/link/<name>, /l/<name>, /<name>, /link?<name> and /link#<name>,
   in any letter case (QR puzzle codes use uppercase so they stay small).
   The table lives in /links.json; edit it there. */
(function () {
  function nameFromUrl() {
    var q = location.search.replace(/^\?/, "").split("&")[0].replace(/^(id|to|go)=/i, "");
    var h = location.hash.replace(/^#/, "");
    var p = location.pathname.replace(/\/+$/, "").replace(/\/index\.html$/i, "").split("/").filter(Boolean);
    if (p.length && /^(link|l)$/i.test(p[0])) p.shift();
    var raw = q || h || p.join("-");
    try { raw = decodeURIComponent(raw); } catch (e) {}
    return raw.toLowerCase().replace(/[^a-z0-9-]/g, "");
  }
  function show(id) {
    var el = document.getElementById(id);
    if (el) el.hidden = false;
  }
  var name = nameFromUrl();
  if (!name) { show("empty"); return; }
  fetch("/links.json", { cache: "no-cache" })
    .then(function (r) { return r.json(); })
    .then(function (t) {
      var hit = t.links && t.links[name];
      if (hit && /^https?:\/\//.test(hit.to)) {
        var a = document.getElementById("manual");
        if (a) a.href = hit.to;
        show("going");
        location.replace(hit.to);
      } else {
        show("missing");
      }
    })
    .catch(function () { show("missing"); });
})();
