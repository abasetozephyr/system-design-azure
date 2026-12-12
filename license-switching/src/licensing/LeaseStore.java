package licensing;

import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.util.Optional;

/**
 * The last lease that verified, kept so a restart offline does not throw the user
 * back to free features. The file is a hint, never authority: it is verified on
 * every read, so editing it by hand buys nothing.
 *
 * <p>The write is the careful part. The text goes to a temporary file, that file
 * is forced to the device, and then it is renamed over the old one, so a crash
 * leaves either the previous lease or the new one and never half of each.
 */
public final class LeaseStore {
    private final Path file;
    private final LeaseVerifier verifier;

    public LeaseStore(Path file, LeaseVerifier verifier) {
        this.file = file;
        this.verifier = verifier;
    }

    /** Empty when there is no file, or the file does not read as a signed lease. */
    public Optional<Lease> load() {
        if (!Files.exists(file)) {
            return Optional.empty();
        }
        try {
            Lease lease = LeaseCodec.decode(Files.readString(file, StandardCharsets.UTF_8));
            if (!verifier.verify(lease)) {
                System.err.println("licence store: ignoring a lease that does not verify");
                return Optional.empty();
            }
            return Optional.of(lease);
        } catch (IOException | RuntimeException e) {
            System.err.println("licence store: ignoring an unreadable lease (" + e.getMessage() + ")");
            return Optional.empty();
        }
    }

    public void save(Lease lease) {
        try {
            Path absolute = file.toAbsolutePath();
            Path parent = absolute.getParent();
            if (parent != null) {
                Files.createDirectories(parent);
            }
            Path temporary = absolute.resolveSibling(absolute.getFileName() + ".tmp");
            byte[] bytes = LeaseCodec.encode(lease).getBytes(StandardCharsets.UTF_8);
            try (FileChannel channel = FileChannel.open(temporary,
                    StandardOpenOption.CREATE,
                    StandardOpenOption.WRITE,
                    StandardOpenOption.TRUNCATE_EXISTING)) {
                ByteBuffer buffer = ByteBuffer.wrap(bytes);
                while (buffer.hasRemaining()) {
                    channel.write(buffer);
                }
                channel.force(true);
            }
            try {
                Files.move(temporary, absolute,
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(temporary, absolute, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException e) {
            // A licence is not worth crashing an application over: it stays in
            // memory, and the next heartbeat writes again.
            System.err.println("licence store: could not save the lease (" + e.getMessage() + ")");
        }
    }

    public void clear() {
        try {
            Files.deleteIfExists(file);
        } catch (IOException e) {
            System.err.println("licence store: could not clear the lease (" + e.getMessage() + ")");
        }
    }

    public Path file() {
        return file;
    }
}
