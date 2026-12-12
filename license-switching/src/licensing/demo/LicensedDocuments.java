package licensing.demo;

import java.util.List;
import java.util.Objects;
import licensing.Capability;
import licensing.LicenseGate;
import licensing.WriteTicket;

/**
 * The Decorator: it has the same interface as the core and adds exactly one
 * thing, the gate in front of every operation. Because it is the implementation
 * the application is wired with, a new feature cannot forget the check — it has
 * no other way to reach the core.
 *
 * <p>Reads pass one capability. Writes go through a ticket, so the work between
 * the two checks happens under the authority the check granted.
 */
public final class LicensedDocuments implements Documents {
    private final Documents core;
    private final LicenseGate gate;

    public LicensedDocuments(Documents core, LicenseGate gate) {
        this.core = Objects.requireNonNull(core, "a core is required");
        this.gate = Objects.requireNonNull(gate, "a gate is required");
    }

    @Override
    public String summary() {
        return gate.read(Capability.READ_BASIC, core::summary);
    }

    @Override
    public List<String> history() {
        return gate.read(Capability.READ_EXTENDED, core::history);
    }

    @Override
    public String export() {
        return gate.read(Capability.READ_EXTENDED, core::export);
    }

    @Override
    public void save(String id, String body) {
        WriteTicket ticket = gate.beginWrite();
        ticket.commit(() -> core.save(id, body));
    }

    @Override
    public void delete(String id) {
        WriteTicket ticket = gate.beginWrite();
        ticket.commit(() -> core.delete(id));
    }
}
