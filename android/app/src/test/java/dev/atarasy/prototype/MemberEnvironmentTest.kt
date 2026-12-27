package dev.atarasy.prototype

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MemberEnvironmentTest {
    @Test fun `development origin and relying party are one closed scope`() {
        assertEquals("development", MemberEnvironment.development.name)
        assertEquals("https://api-dev.vox.delivery", MemberEnvironment.development.origin)
        assertEquals("api-dev.vox.delivery", MemberEnvironment.development.relyingPartyId)
    }

    @Test fun `default port and root are canonicalised without changing the saved host scope`() {
        val environment = MemberEnvironment.create("test", "https://UNIT.example.:443/")
        assertEquals("https://UNIT.example.", environment.origin)
        assertEquals("UNIT.example.", environment.relyingPartyId)
    }

    @Test fun `release requires a separate HTTPS relying party`() {
        assertEquals("production", MemberEnvironment.production("https://member.example").name)
        assertThrows(Exception::class.java) { MemberEnvironment.production("") }
        assertThrows(IllegalArgumentException::class.java) {
            MemberEnvironment.production("https://API-DEV.vox.delivery.:443")
        }
    }

    @Test fun `production host move uses an independent RP and excludes development`() {
        val source = MemberEnvironment.production("https://member.example")
        assertEquals("https://OTHER.example", source.moveTarget("other", "https://OTHER.example/").origin)
        assertThrows(IllegalArgumentException::class.java) {
            source.moveTarget("other", "https://MEMBER.example.:8443")
        }
        assertThrows(IllegalArgumentException::class.java) {
            source.moveTarget("other", "https://API-DEV.vox.delivery.:8443")
        }
    }

    @Test fun `non HTTPS credentials paths queries and fragments are refused`() {
        listOf(
            "http://unit.example", "https://user@unit.example", "https://unit.example/path",
            "https://unit.example?q=1", "https://unit.example#fragment",
            "https://unit.example:0", "https://unit.example:65536",
        ).forEach { origin ->
            assertThrows(origin, IllegalArgumentException::class.java) { MemberEnvironment.create("test", origin) }
        }
    }
}
