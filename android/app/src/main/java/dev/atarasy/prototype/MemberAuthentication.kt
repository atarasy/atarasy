package dev.atarasy.prototype

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.nio.charset.StandardCharsets
import java.util.UUID

data class MemberCeremony(
    val id: String,
    val expiresAt: Long,
    val publicKeyJson: String,
    val registration: Boolean,
)

data class MemberSessionGrant(val id: String, val token: String, val expiresAt: Long)

sealed interface MemberAuthenticationResult {
    data class SignedIn(val session: MemberSessionInfo) : MemberAuthenticationResult
    data object Registered : MemberAuthenticationResult
    data object Cancelled : MemberAuthenticationResult
    data object NoCredential : MemberAuthenticationResult
    data class Failed(val failure: MemberFailure) : MemberAuthenticationResult
}

object MemberAuthenticationWire {
    private val json = Json { ignoreUnknownKeys = false; isLenient = false }
    private val jsonNumber = Regex("-?(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?:[eE][+-]?[0-9]+)?")
    private val ceremonyKeys = setOf("id", "expiresAt", "publicKey")

    fun invitationBody(invitation: String): ByteArray {
        require(Regex("^aen1_[A-Za-z0-9_-]{43}$").matches(invitation))
        return buildJsonObject { put("invitation", JsonPrimitive(invitation)) }.toString().toByteArray()
    }

    fun ceremony(bytes: ByteArray, environment: MemberEnvironment, registration: Boolean, now: Long): MemberCeremony {
        val (root, rawPublicKey) = passkeyResponse(bytes)
        if (root.keys != ceremonyKeys) throw MemberFailure.Malformed
        val id = root.string("id"); val expiresAt = root.long("expiresAt")
        if (!canonicalUuid(id) || expiresAt <= now || expiresAt > Canonical.MAXIMUM_INTEGER) throw MemberFailure.Malformed
        val publicKey = try { root.getValue("publicKey").jsonObject } catch (_: Exception) { throw MemberFailure.Malformed }
        if (registration) validateRegistration(publicKey, environment) else validateAuthentication(publicKey, environment)
        return MemberCeremony(id, expiresAt, rawPublicKey, registration)
    }

    fun verificationBody(ceremony: MemberCeremony, responseJson: String): ByteArray {
        val response = objectValue(responseJson)
        if (responseJson.toByteArray().size > 1_048_576) throw MemberFailure.Malformed
        return buildJsonObject { put("id", JsonPrimitive(ceremony.id)); put("response", response) }.toString().toByteArray()
    }

    fun registered(bytes: ByteArray): Boolean {
        val value = objectValue(bytes.toString(StandardCharsets.UTF_8))
        return value.keys == setOf("registered") && value["registered"] == JsonPrimitive(true)
    }

    fun grant(bytes: ByteArray): MemberSessionGrant {
        val value = objectValue(bytes.toString(StandardCharsets.UTF_8))
        if (value.keys != setOf("id", "token", "expiresAt")) throw MemberFailure.Malformed
        return MemberSessionGrant(value.string("id"), value.string("token"), value.long("expiresAt"))
    }

    fun validate(ceremony: MemberCeremony, environment: MemberEnvironment, registration: Boolean, now: Long) {
        if (ceremony.registration != registration || !canonicalUuid(ceremony.id) || ceremony.expiresAt <= now || ceremony.expiresAt > Canonical.MAXIMUM_INTEGER) throw MemberFailure.Expired
        val publicKey = objectValue(ceremony.publicKeyJson)
        if (registration) validateRegistration(publicKey, environment) else validateAuthentication(publicKey, environment)
    }

    private fun validateAuthentication(value: JsonObject, environment: MemberEnvironment) {
        if (value.keys != setOf("challenge", "rpId", "timeout", "userVerification", "allowCredentials") ||
            value.string("rpId") != environment.relyingPartyId || value.string("userVerification") != "required" || value.getValue("allowCredentials").jsonArray.isNotEmpty()) throw MemberFailure.ScopeMismatch
        challengeAndTimeout(value)
    }

    private fun validateRegistration(value: JsonObject, environment: MemberEnvironment) {
        if (value.keys != setOf("challenge", "rp", "user", "pubKeyCredParams", "timeout", "attestation", "excludeCredentials", "authenticatorSelection", "extensions", "hints")) throw MemberFailure.Malformed
        challengeAndTimeout(value)
        val rp = value.getValue("rp").jsonObject
        val user = value.getValue("user").jsonObject
        val selection = value.getValue("authenticatorSelection").jsonObject
        if (rp.keys != setOf("name", "id") || rp.string("id") != environment.relyingPartyId || rp.string("name").isEmpty() ||
            user.keys != setOf("id", "name", "displayName") || !base64url(user.string("id")) || user.string("name").isEmpty() ||
            value.string("attestation") != "none" || value.getValue("excludeCredentials").jsonArray.isNotEmpty() || value.getValue("hints").jsonArray.isNotEmpty() ||
            selection.keys != setOf("residentKey", "userVerification", "requireResidentKey") || selection.string("residentKey") != "required" ||
            selection.string("userVerification") != "required" || selection["requireResidentKey"] != JsonPrimitive(true) ||
            value.getValue("extensions").jsonObject != JsonObject(mapOf("credProps" to JsonPrimitive(true)))) throw MemberFailure.ScopeMismatch
        val algorithms = value.getValue("pubKeyCredParams").jsonArray
        if (algorithms.size != 1 || algorithms.single().jsonObject != JsonObject(mapOf("alg" to JsonPrimitive(-7), "type" to JsonPrimitive("public-key")))) throw MemberFailure.ScopeMismatch
    }

    private fun challengeAndTimeout(value: JsonObject) {
        if (!Regex("^[A-Za-z0-9_-]{43}$").matches(value.string("challenge"))) throw MemberFailure.Malformed
        val timeout = value.long("timeout"); if (timeout !in 1..3_600_000) throw MemberFailure.Malformed
    }
    internal fun checkJsonStructure(text: String, uniqueKeys: Boolean = false) {
        val frames = CharArray(64)
        val names = if (uniqueKeys) arrayOfNulls<MutableSet<String>>(frames.size) else null
        var depth = 0
        var index = 0
        while (index < text.length) {
            when (val ch = text[index]) {
                '"' -> {
                    val end = stringEnd(text, index) ?: throw MemberFailure.Malformed
                    val keys = if (depth > 0) names?.get(depth - 1) else null
                    if (keys != null && text.getOrNull(skipSpace(text, end)) == ':') {
                        val key = try { json.parseToJsonElement(text.substring(index, end)).jsonPrimitive.content }
                        catch (_: Exception) { throw MemberFailure.Malformed }
                        if (!keys.add(key)) throw MemberFailure.Malformed
                    }
                    index = end
                    continue
                }
                '{', '[' -> {
                    if (depth == frames.size) throw MemberFailure.Malformed
                    frames[depth] = if (ch == '{') '}' else ']'
                    if (names != null) names[depth] = if (ch == '{') mutableSetOf() else null
                    depth++
                }
                '}', ']' -> {
                    if (depth == 0 || frames[depth - 1] != ch) throw MemberFailure.Malformed
                    depth--
                }
            }
            index++
        }
        if (depth != 0) throw MemberFailure.Malformed
    }
    private fun objectValue(text: String): JsonObject {
        checkJsonStructure(text)
        return try { json.parseToJsonElement(text).jsonObject } catch (_: Exception) { throw MemberFailure.Malformed }
    }
    private fun JsonObject.string(key: String): String = getValue(key).jsonPrimitive.let { if (!it.isString) throw MemberFailure.Malformed; it.content }
    private fun JsonObject.long(key: String): Long = getValue(key).jsonPrimitive.let { if (it.isString) throw MemberFailure.Malformed; try { it.long } catch (_: Exception) { throw MemberFailure.Malformed } }
    private fun base64url(value: String) = value.isNotEmpty() && Regex("^[A-Za-z0-9_-]+$").matches(value)
    private fun canonicalUuid(value: String) = try { UUID.fromString(value).toString() == value } catch (_: Exception) { false }

    /** Preserve the original option bytes after ensuring neither parser can select a different member. */
    internal fun passkeyResponse(bytes: ByteArray): Pair<JsonObject, String> {
        val text = try { bytes.decodeToString(throwOnInvalidSequence = true) } catch (_: Exception) { throw MemberFailure.Malformed }
        val raw = rawObjectMember(text, "publicKey") ?: throw MemberFailure.Malformed
        return objectValue(text) to raw
    }

    internal fun isUnambiguousObject(text: String): Boolean =
        uniqueObject(text) && runCatching { objectValue(text) }.isSuccess

    internal fun rawObjectMember(text: String, wanted: String): String? {
        var result: String? = null
        val valid = uniqueObject(text) { name, from, until ->
            if (name == wanted) result = text.substring(from, until)
        }
        return result.takeIf { valid }
    }

    private fun uniqueObject(text: String, rootMember: ((String, Int, Int) -> Unit)? = null): Boolean {
        val start = skipSpace(text, 0)
        if (text.getOrNull(start) != '{') return false
        val end = uniqueValueEnd(text, start, 0, rootMember) ?: return false
        return skipSpace(text, end) == text.length
    }

    private fun uniqueValueEnd(
        text: String,
        start: Int,
        depth: Int,
        rootMember: ((String, Int, Int) -> Unit)? = null,
    ): Int? {
        if (depth > 64 || start >= text.length) return null
        val opening = text[start]
        if (opening == '"') return stringEnd(text, start)
        if (opening != '{' && opening != '[') {
            var end = start
            while (end < text.length && text[end] !in ",]} \t\r\n") end++
            val token = text.substring(start, end)
            return end.takeIf { token == "true" || token == "false" || token == "null" || jsonNumber.matches(token) }
        }

        val closing = if (opening == '{') '}' else ']'
        val keys = if (opening == '{') mutableSetOf<String>() else null
        var index = skipSpace(text, start + 1)
        if (text.getOrNull(index) == closing) return index + 1
        while (index < text.length) {
            var name: String? = null
            if (keys != null) {
                val keyEnd = stringEnd(text, index) ?: return null
                name = try { json.parseToJsonElement(text.substring(index, keyEnd)).jsonPrimitive.content } catch (_: Exception) { return null }
                if (!keys.add(name)) return null
                index = skipSpace(text, keyEnd)
                if (text.getOrNull(index) != ':') return null
                index = skipSpace(text, index + 1)
            }
            val end = uniqueValueEnd(text, index, depth + 1) ?: return null
            if (name != null) rootMember?.invoke(name, index, end)
            index = skipSpace(text, end)
            when (text.getOrNull(index)) {
                closing -> return index + 1
                ',' -> index = skipSpace(text, index + 1)
                else -> return null
            }
        }
        return null
    }

    private fun skipSpace(text: String, from: Int): Int {
        var i = from
        while (i < text.length && text[i] in " \t\r\n") i++
        return i
    }

    private fun stringEnd(text: String, from: Int): Int? {
        if (text.getOrNull(from) != '"') return null
        var i = from + 1
        while (i < text.length) {
            val c = text[i++]
            when {
                c == '"' -> return i
                c == '\\' -> {
                    val escape = text.getOrNull(i++) ?: return null
                    if (escape == 'u') {
                        val scalar = hexUnit(text, i) ?: return null
                        i += 4
                        if (scalar.isHighSurrogate()) {
                            if (text.getOrNull(i) != '\\' || text.getOrNull(i + 1) != 'u') return null
                            if (hexUnit(text, i + 2)?.isLowSurrogate() != true) return null
                            i += 6
                        } else if (scalar.isLowSurrogate()) return null
                    } else if (escape !in "\"\\/bfnrt") return null
                }
                c.isHighSurrogate() -> if (text.getOrNull(i++)?.isLowSurrogate() != true) return null
                c.isLowSurrogate() || c < ' ' -> return null
            }
        }
        return null
    }

    private fun hexUnit(text: String, offset: Int): Char? {
        if (offset > text.length - 4) return null
        val hex = text.substring(offset, offset + 4)
        if (hex.any { it !in '0'..'9' && it !in 'a'..'f' && it !in 'A'..'F' }) return null
        return hex.toInt(16).toChar()
    }
}

class MemberAuthenticationFlow(private val sessions: MemberSessionClient, private val passkeys: PasskeyCeremonies) {
    suspend fun signIn(): MemberAuthenticationResult {
        val ceremony = try { sessions.loginOptions() } catch (failure: MemberFailure) { return MemberAuthenticationResult.Failed(failure) }
        return when (val result = passkeys.authenticate(ceremony.publicKeyJson)) {
            is PasskeyResult.Completed -> try { MemberAuthenticationResult.SignedIn(sessions.finishLogin(ceremony, result.responseJson)) } catch (failure: MemberFailure) { MemberAuthenticationResult.Failed(failure) }
            PasskeyResult.Cancelled -> MemberAuthenticationResult.Cancelled
            PasskeyResult.Unavailable -> MemberAuthenticationResult.NoCredential
            is PasskeyResult.Failed -> MemberAuthenticationResult.Failed(MemberFailure.Unavailable)
        }
    }

    suspend fun register(invitation: String): MemberAuthenticationResult {
        val ceremony = try { sessions.enrollmentOptions(invitation) } catch (failure: MemberFailure) { return MemberAuthenticationResult.Failed(failure) }
        return when (val result = passkeys.register(ceremony.publicKeyJson)) {
            is PasskeyResult.Completed -> try { sessions.finishEnrollment(ceremony, result.responseJson); MemberAuthenticationResult.Registered } catch (failure: MemberFailure) { MemberAuthenticationResult.Failed(failure) }
            PasskeyResult.Cancelled -> MemberAuthenticationResult.Cancelled
            PasskeyResult.Unavailable -> MemberAuthenticationResult.NoCredential
            is PasskeyResult.Failed -> MemberAuthenticationResult.Failed(MemberFailure.Unavailable)
        }
    }
}
