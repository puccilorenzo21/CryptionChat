package com.lollo1344.cryptionchat

import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.URLSpan
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

object ChangelogHtmlFormatter {

    private val DOCTYPE_REGEX = Regex("(?is)<!DOCTYPE[^>]*>")
    private val COMMENT_REGEX = Regex("(?s)<!--.*?-->")
    private val HEAD_REGEX = Regex("(?is)<head\\b[^>]*>.*?</head>")
    private val STYLE_REGEX = Regex("(?is)<style\\b[^>]*>.*?</style>")
    private val SCRIPT_REGEX = Regex("(?is)<script\\b[^>]*>.*?</script>")
    private val NOSCRIPT_REGEX = Regex("(?is)<noscript\\b[^>]*>.*?</noscript>")
    private val DANGEROUS_BLOCK_REGEX = Regex("(?is)<(iframe|object|embed|svg|math|form|input|button|textarea|select)\\b[^>]*>.*?</\\1>")
    private val DANGEROUS_SELF_REGEX = Regex("(?is)<(iframe|object|embed|svg|math|form|input|button|meta|link|base|img)\\b[^>]*/?>")
    private val DANGEROUS_ORPHAN_TAG_REGEX = Regex("(?is)</?(script|style|noscript|iframe|object|embed|svg|math|form|input|button|textarea|select|meta|link|base|img)\\b[^>]*>")
    private val EVENT_ATTR_REGEX = Regex("(?is)\\s+on[a-z]+\\s*=\\s*(\"[^\"]*\"|'[^']*'|[^\\s>]+)")
    private val HR_REGEX = Regex("(?is)<hr\\b[^>]*/?>")
    private val UL_OPEN_REGEX = Regex("(?is)<[uo]l\\b[^>]*>")
    private val UL_CLOSE_REGEX = Regex("(?is)</[uo]l>")
    private val LI_OPEN_REGEX = Regex("(?is)<li\\b[^>]*>")
    private val LI_CLOSE_REGEX = Regex("(?is)</li>")
    private val MULTI_BR_REGEX = Regex("(?is)(<br\\s*/?>\\s*){3,}")
    private val LEADING_BR_REGEX = Regex("(?is)^(\\s|<br\\s*/?>)+")

    private val ALLOWED_LINK_HOSTS = setOf(
        "your-server.example.com",
        "www.your-server.example.com",
        "github.com"
    )

    fun escapeHtml(raw: String): String {
        return raw
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
            .replace("\"", "&quot;")
            .replace("'", "&#39;")
    }

    /**
     * Rimuove iterativamente tag/attributi pericolosi fino a convergenza (impedisce bypass annidati
     * come `<scr<script>ipt>`) e formatta elenchi e separatori per `HtmlCompat.fromHtml`.
     */
    fun prepareForAndroidHtml(rawHtml: String): String {
        if (rawHtml.isBlank()) return ""

        var cleaned = rawHtml
        var prev: String
        var iterations = 0
        do {
            prev = cleaned
            cleaned = cleaned
                .replace(DOCTYPE_REGEX, "")
                .replace(COMMENT_REGEX, "")
                .replace(HEAD_REGEX, "")
                .replace(STYLE_REGEX, "")
                .replace(SCRIPT_REGEX, "")
                .replace(NOSCRIPT_REGEX, "")
                .replace(DANGEROUS_BLOCK_REGEX, "")
                .replace(DANGEROUS_SELF_REGEX, "")
                .replace(DANGEROUS_ORPHAN_TAG_REGEX, "")
                .replace(EVENT_ATTR_REGEX, "")
            iterations++
        } while (cleaned != prev && iterations < 5)

        cleaned = cleaned
            .replace(UL_OPEN_REGEX, "<br>")
            .replace(UL_CLOSE_REGEX, "<br>")
            .replace(LI_OPEN_REGEX, "• ")
            .replace(LI_CLOSE_REGEX, "<br>")
            .replace(HR_REGEX, "<br>────────────────────<br>")
            .replace(MULTI_BR_REGEX, "<br><br>")
            .replace(LEADING_BR_REGEX, "")
            .trim()

        return cleaned
    }

    internal fun isAllowedLinkUrl(rawUrl: String?): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        val parsed = rawUrl.trim().toHttpUrlOrNull() ?: return false
        if (!parsed.scheme.equals("https", ignoreCase = true)) return false
        return ALLOWED_LINK_HOSTS.any { parsed.host.equals(it, ignoreCase = true) }
    }

    /**
     * Rimuove tutti gli URLSpan non conformi (es. `javascript:`, `intent:`, `http:`, domini non fidati).
     */
    fun sanitizeSpannedLinks(spanned: Spanned): Spanned {
        val builder = SpannableStringBuilder(spanned)
        val spans = builder.getSpans(0, builder.length, URLSpan::class.java)
        for (span in spans) {
            if (!isAllowedLinkUrl(span.url)) {
                builder.removeSpan(span)
            }
        }
        return builder
    }
}
