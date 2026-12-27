package dev.atarasy.prototype

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class PasskeyRequestTest {
    @Test fun `server ceremony JSON retains every byte before Credential Manager`() {
        val json = """{ "challenge":"AA_-", "extensions":{"path":"a/b","x":true} }"""
        assertEquals(json, ServerCeremonyJson.from(json).exact)
        assertThrows(IllegalArgumentException::class.java) { ServerCeremonyJson.from("") }
        assertThrows(IllegalArgumentException::class.java) { ServerCeremonyJson.from("x".repeat(1_048_577)) }
    }

    @Test fun `only unambiguous JSON objects reach the credential gateway`() {
        val valid = """{ "extensions" : { "name" : "\uD83D\uDE00" }, "challenge" : "fixture" }"""
        assertEquals(valid, ServerCeremonyJson.from(valid).exact)
        for (invalid in listOf(
            """{ "extensions" : { "name" : "value", "\u006eame" : "value" } }""",
            """{ "extensions" : { "name" : "\uD800" } }""",
            """{ "extensions" : { "name" : "\uDC00" } }""",
            """{ "timeout" : 030000 }""",
            "[]",
        )) {
            assertThrows(IllegalArgumentException::class.java) { ServerCeremonyJson.from(invalid) }
        }
    }

    @Test fun `passkey responses validate UTF-8 and the whole envelope before decoding options`() {
        val options = """{ "challenge" : "fixture", "extensions" : {"label":"日本語"} }"""
        val envelope = """{"publicKey":$options,"metadata":{"status":"ready"}}"""
        assertEquals(options, MemberAuthenticationWire.passkeyResponse(envelope.toByteArray()).second)
        val duplicate = envelope.replace("\"status\":\"ready\"", "\"status\":\"ready\",\"status\":\"ready\"")
        assertThrows(MemberFailure.Malformed::class.java) { MemberAuthenticationWire.passkeyResponse(duplicate.toByteArray()) }
        val tooDeep = """{"publicKey":$options,"metadata":${"[".repeat(65)}0${"]".repeat(65)}}"""
        assertThrows(MemberFailure.Malformed::class.java) { MemberAuthenticationWire.passkeyResponse(tooDeep.toByteArray()) }
        val invalidUtf8 = "{\"publicKey\":{\"label\":\"".toByteArray() + byteArrayOf(0xC3.toByte()) + "\"}}".toByteArray()
        assertThrows(MemberFailure.Malformed::class.java) { MemberAuthenticationWire.passkeyResponse(invalidUtf8) }
    }
}
