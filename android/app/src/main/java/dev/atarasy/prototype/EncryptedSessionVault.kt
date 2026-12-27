package dev.atarasy.prototype

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.KeyStore
import java.security.MessageDigest
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

interface EnvelopeCipher {
    fun seal(clear: ByteArray, authenticatedData: ByteArray): ByteArray
    fun open(envelope: ByteArray, authenticatedData: ByteArray): ByteArray
}

class AesGcmEnvelopeCipher(
    private val key: () -> SecretKey,
    private val decryptionKey: () -> SecretKey,
) : EnvelopeCipher {
    constructor(key: () -> SecretKey) : this(key, key)

    override fun seal(clear: ByteArray, authenticatedData: ByteArray): ByteArray {
        require(clear.size <= 1_048_576 && authenticatedData.size <= 4_096)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        // AndroidKeyStore requires the encryption provider to generate the IV.
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val nonce = cipher.iv
        require(nonce.size == 12)
        cipher.updateAAD(authenticatedData)
        val encrypted = cipher.doFinal(clear)
        return ByteBuffer.allocate(8 + nonce.size + encrypted.size).putInt(1).putInt(nonce.size).put(nonce).put(encrypted).array()
    }

    override fun open(envelope: ByteArray, authenticatedData: ByteArray): ByteArray {
        require(envelope.size in 8..1_048_640 && authenticatedData.size <= 4_096)
        val input = ByteBuffer.wrap(envelope)
        require(input.int == 1)
        val nonceSize = input.int; require(nonceSize == 12 && input.remaining() >= nonceSize + 16)
        val nonce = ByteArray(nonceSize).also(input::get)
        val encrypted = ByteArray(input.remaining()).also(input::get)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, decryptionKey(), GCMParameterSpec(128, nonce)); cipher.updateAAD(authenticatedData)
        return cipher.doFinal(encrypted)
    }
}

class AndroidInstallationCipher(alias: String = "dev.atarasy.prototype.installation.v1") : EnvelopeCipher {
    companion object {
        private val keyCreationLock = Any()
    }

    private val safeAlias = alias.also { require(Regex("^[A-Za-z0-9._-]{1,128}$").matches(it)) }
    private val delegate = AesGcmEnvelopeCipher(::installationKey, ::existingKey)

    private fun readKey(): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return store.getKey(safeAlias, null) as? SecretKey
    }

    private fun existingKey(): SecretKey = readKey() ?: throw MemberFailure.Storage

    private fun installationKey(): SecretKey = synchronized(keyCreationLock) {
        // First writes from different vaults share this alias and must never replace each other's key.
        readKey()?.let { return@synchronized it }
        val parameters = KeyGenParameterSpec.Builder(safeAlias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setRandomizedEncryptionRequired(true)
        parameters.setUnlockedDeviceRequired(true)
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run { init(parameters.build()); generateKey() }
    }

    override fun seal(clear: ByteArray, authenticatedData: ByteArray) = delegate.seal(clear, authenticatedData)
    override fun open(envelope: ByteArray, authenticatedData: ByteArray) = delegate.open(envelope, authenticatedData)
}

interface MemberCleanupJournal {
    fun pendingCleanup(environment: MemberEnvironment): String?
    fun recordCleanup(environment: MemberEnvironment, household: String)
    fun completeCleanup(environment: MemberEnvironment, household: String)
}

interface MemberLeaveConfirmationJournal {
    fun pendingLeaveConfirmations(environment: MemberEnvironment): List<MemberLeaveConfirmation>
    fun saveLeaveConfirmation(environment: MemberEnvironment, record: MemberLeaveConfirmation)
    fun forgetLeaveConfirmation(environment: MemberEnvironment, preparation: String)
}

interface MemberHostMoveJournal {
    fun pendingHostMove(environment: MemberEnvironment): PendingMemberHostMove?
    fun saveHostMove(environment: MemberEnvironment, record: PendingMemberHostMove)
    fun forgetHostMove(environment: MemberEnvironment, move: String)
}

class EncryptedFileSessionVault(private val directory: File, private val cipher: EnvelopeCipher) : MemberSessionVault, MemberCleanupJournal, MemberLeaveConfirmationJournal, MemberHostMoveJournal {
    companion object {
        private val cleanupLock = Any()
        private const val LEAVE_CONFIRMATION_LIMIT = 16
        private const val LEAVE_CONFIRMATION_BYTES = LEAVE_CONFIRMATION_LIMIT * 8_192
    }
    init { require(directory.exists() || directory.mkdirs()) }

    override fun load(environment: MemberEnvironment, household: String): StoredMemberSession? {
        val file = file(environment, household)
        if (!file.exists()) return null
        return try {
            val value = MemberSessionCodec.decodeStored(environment, cipher.open(file.readBytes(), aad(environment, household)))
            if (value.info.household != household) throw MemberFailure.Storage
            value
        } catch (failure: MemberFailure) { throw failure } catch (_: Exception) { throw MemberFailure.Storage }
    }

    override fun save(environment: MemberEnvironment, session: StoredMemberSession) {
        val target = file(environment, session.info.household)
        write(target, MemberSessionCodec.encodeStored(environment, session), aad(environment, session.info.household))
    }

    private fun write(target: File, clear: ByteArray, authentication: ByteArray) {
        val temporary = File(directory, ".${target.name}.${System.nanoTime()}.tmp")
        try {
            val envelope = cipher.seal(clear, authentication)
            FileOutputStream(temporary).use { it.write(envelope); it.fd.sync() }
            try { Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING) }
            catch (_: Exception) { Files.move(temporary.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING) }
        } catch (failure: Exception) { temporary.delete(); if (failure is MemberFailure) throw failure else throw MemberFailure.Storage }
    }

    override fun remove(environment: MemberEnvironment, household: String) {
        val target = file(environment, household)
        if (target.exists() && !target.delete()) throw MemberFailure.Storage
    }

    override fun pendingCleanup(environment: MemberEnvironment): String? = synchronized(cleanupLock) {
        val file = cleanupFile(environment)
        if (!file.exists()) return@synchronized null
        if (!file.isFile || file.length() !in 1..2_112) throw MemberFailure.Storage
        val clear = try { cipher.open(file.readBytes(), cleanupAad(environment)) } catch (_: Exception) { throw MemberFailure.Storage }
        val household = clear.toString(Charsets.UTF_8)
        if (clear.size !in 1..2_048 || !household.toByteArray().contentEquals(clear)) throw MemberFailure.Storage
        household
    }

    override fun recordCleanup(environment: MemberEnvironment, household: String) = synchronized(cleanupLock) {
        val clear = household.toByteArray()
        if (clear.size !in 1..2_048) throw MemberFailure.Storage
        val pending = pendingCleanup(environment)
        if (pending != null && pending != household) throw MemberFailure.Storage
        if (pending == null) write(cleanupFile(environment), clear, cleanupAad(environment))
    }

    override fun completeCleanup(environment: MemberEnvironment, household: String) = synchronized(cleanupLock) {
        val pending = pendingCleanup(environment) ?: return@synchronized
        if (pending != household) throw MemberFailure.Storage
        val file = cleanupFile(environment)
        if (!file.delete() && file.exists()) throw MemberFailure.Storage
    }

    override fun pendingLeaveConfirmations(environment: MemberEnvironment): List<MemberLeaveConfirmation> = synchronized(cleanupLock) {
        val file = confirmationFile(environment)
        if (!file.exists()) return@synchronized emptyList()
        if (!file.isFile || file.length() !in 1..LEAVE_CONFIRMATION_BYTES) throw MemberFailure.Storage
        try {
            val clear = cipher.open(file.readBytes(), confirmationAad(environment))
            val root = Json.parseToJsonElement(clear.decodeToString(throwOnInvalidSequence = true))
            // Existing installations may have the original single record.
            val rows = if (root is JsonArray) root else listOf(root)
            require(rows.size in 1..LEAVE_CONFIRMATION_LIMIT)
            rows.map { value ->
                val row = value.jsonObject
                require(row.keys == setOf("household", "credential", "preparation", "capability"))
                fun field(key: String) = row.getValue(key).jsonPrimitive.let { require(it.isString); it.content }
                MemberLeaveConfirmation(field("household"), field("credential"), field("preparation"), field("capability"))
                    .also(::checkConfirmation)
            }.also { records ->
                require(records.map { it.preparation }.distinct().size == records.size)
            }
        } catch (_: Exception) {
            throw MemberFailure.Storage
        }
    }

    override fun saveLeaveConfirmation(environment: MemberEnvironment, record: MemberLeaveConfirmation) = synchronized(cleanupLock) {
        checkConfirmation(record)
        val current = pendingLeaveConfirmations(environment)
        val samePreparation = current.firstOrNull { it.preparation == record.preparation }
        if (samePreparation != null) {
            if (samePreparation.household != record.household || samePreparation.credential != record.credential ||
                samePreparation.capability != record.capability) throw MemberFailure.Storage
            return@synchronized
        }
        writeLeaveConfirmations(environment, current + record)
    }

    override fun forgetLeaveConfirmation(environment: MemberEnvironment, preparation: String) = synchronized(cleanupLock) {
        val current = pendingLeaveConfirmations(environment)
        val remaining = current.filterNot { it.preparation == preparation }
        if (remaining.size != current.size) writeLeaveConfirmations(environment, remaining)
    }

    private fun writeLeaveConfirmations(environment: MemberEnvironment, records: List<MemberLeaveConfirmation>) {
        val file = confirmationFile(environment)
        if (records.isEmpty()) {
            if (!file.delete() && file.exists()) throw MemberFailure.Storage
            return
        }
        if (records.size > LEAVE_CONFIRMATION_LIMIT) throw MemberFailure.Storage
        val clear = JsonArray(records.map { record ->
            buildJsonObject {
                put("household", JsonPrimitive(record.household))
                put("credential", JsonPrimitive(record.credential))
                put("preparation", JsonPrimitive(record.preparation))
                put("capability", JsonPrimitive(record.capability))
            }
        }).toString().toByteArray()
        if (clear.size > LEAVE_CONFIRMATION_BYTES - 64) throw MemberFailure.Storage
        write(file, clear, confirmationAad(environment))
    }

    override fun pendingHostMove(environment: MemberEnvironment): PendingMemberHostMove? = synchronized(cleanupLock) {
        val file = hostMoveFile(environment)
        if (!file.exists()) return@synchronized null
        if (!file.isFile || file.length() !in 1..32_832) throw MemberFailure.Storage
        try {
            val clear = cipher.open(file.readBytes(), hostMoveAad(environment))
            val row = MemberHostMoveWire.objectOf(clear.decodeToString(throwOnInvalidSequence = true))
            require(row.keys == setOf("receipt", "credential", "attestation"))
            val receipt = row.getValue("receipt").jsonObject
            val household = receipt.getValue("household").jsonPrimitive.content
            val credential = row.getValue("credential").jsonPrimitive.let { require(it.isString); it.content }
            val attestation = row.getValue("attestation").let { if (it == JsonNull) null else it.jsonObject }
            PendingMemberHostMove(MemberHostMoveWire.receipt(receipt, household, source = environment.origin), credential, attestation)
                .also(::checkHostMove)
        } catch (_: Exception) {
            throw MemberFailure.Storage
        }
    }

    override fun saveHostMove(environment: MemberEnvironment, record: PendingMemberHostMove) = synchronized(cleanupLock) {
        checkHostMove(record)
        if (record.receipt.sourceOrigin != environment.origin) throw MemberFailure.Storage
        val current = pendingHostMove(environment)
        if (current != null && (current.receipt != record.receipt || current.credential != record.credential ||
                (current.attestation != null && current.attestation != record.attestation))) throw MemberFailure.Storage
        val clear = buildJsonObject {
            put("receipt", MemberHostMoveWire.receiptJson(record.receipt))
            put("credential", JsonPrimitive(record.credential))
            put("attestation", record.attestation ?: JsonNull)
        }.toString().toByteArray()
        if (clear.size !in 1..32_768) throw MemberFailure.Storage
        write(hostMoveFile(environment), clear, hostMoveAad(environment))
    }

    override fun forgetHostMove(environment: MemberEnvironment, move: String) = synchronized(cleanupLock) {
        val current = pendingHostMove(environment) ?: return@synchronized
        if (current.receipt.move != move) throw MemberFailure.Storage
        val file = hostMoveFile(environment)
        if (!file.delete() && file.exists()) throw MemberFailure.Storage
    }

    private fun checkHostMove(record: PendingMemberHostMove) {
        if (record.receipt.household.isEmpty() || !MemberHostMoveWire.uuid(record.receipt.move) ||
            !Regex("^[A-Za-z0-9_-]{1,2048}$").matches(record.credential)) throw MemberFailure.Storage
    }

    private fun hostMoveFile(environment: MemberEnvironment) =
        File(directory, Canonical.digest(hostMoveAad(environment).decodeToString()) + ".move")
    private fun hostMoveAad(environment: MemberEnvironment) =
        listOf("atarasy.android-host-move-aad.1", environment.name, environment.origin).joinToString("\n").toByteArray()

    private fun checkConfirmation(record: MemberLeaveConfirmation) {
        if (record.household.toByteArray().size !in 1..2_048 || !Regex("^[A-Za-z0-9_-]{1,2048}$").matches(record.credential) ||
            !MemberLeaveWire.uuid(record.preparation) || !MemberLeaveWire.capability(record.capability)) throw MemberFailure.Storage
    }

    private fun confirmationFile(environment: MemberEnvironment) =
        File(directory, Canonical.digest(confirmationAad(environment).toString(Charsets.UTF_8)) + ".leave")
    private fun confirmationAad(environment: MemberEnvironment) =
        listOf("atarasy.android-leave-confirmation-aad.1", environment.name, environment.origin).joinToString("\n").toByteArray()

    private fun cleanupFile(environment: MemberEnvironment) = File(directory, Canonical.digest(cleanupAad(environment).toString(Charsets.UTF_8)) + ".cleanup")
    private fun cleanupAad(environment: MemberEnvironment) = listOf("atarasy.android-cleanup-aad.1", environment.name, environment.origin).joinToString("\n").toByteArray()

    private fun file(environment: MemberEnvironment, household: String): File {
        require(household.isNotEmpty())
        val digest = MessageDigest.getInstance("SHA-256").digest(aad(environment, household)).joinToString("") { "%02x".format(it) }
        return File(directory, "$digest.session")
    }
    private fun aad(environment: MemberEnvironment, household: String) = listOf("atarasy.android-session-aad.1", environment.name, environment.origin, household).joinToString("\n").toByteArray()
}
