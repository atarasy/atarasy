package dev.atarasy.prototype

import java.net.URI

class MemberEnvironment private constructor(val name: String, val origin: String, val relyingPartyId: String) {
    // Compare DNS aliases without changing the established origin used to scope stored data.
    private val relyingPartyHost get() = relyingPartyId.lowercase().trimEnd('.')

    fun moveTarget(name: String, origin: String): MemberEnvironment {
        val target = create(name, origin)
        require(target.relyingPartyHost != relyingPartyHost)
        require(this.name != "production" || target.relyingPartyHost != development.relyingPartyHost)
        return target
    }

    companion object {
        fun create(name: String, origin: String): MemberEnvironment {
            require(Regex("^[A-Za-z0-9_-]+$").matches(name))
            val uri = URI(origin)
            require(uri.scheme == "https" && !uri.host.isNullOrEmpty() && uri.userInfo == null && uri.query == null && uri.fragment == null)
            require(uri.path.isNullOrEmpty() || uri.path == "/")
            require(uri.port == -1 || uri.port in 1..65535)
            val port = if (uri.port == 443) -1 else uri.port
            val canonical = URI("https", null, uri.host, port, null, null, null).toASCIIString()
            return MemberEnvironment(name, canonical, uri.host)
        }

        val development = create("development", "https://api-dev.vox.delivery")

        fun production(origin: String): MemberEnvironment {
            val value = create("production", origin)
            require(value.relyingPartyHost != development.relyingPartyHost)
            return value
        }
    }
}
