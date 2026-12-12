package licensing;

/**
 * Told after a snapshot is published, so the UI, the menu bar and any telemetry
 * can react to a tier change without polling the engine. A listener must not
 * block, must not run a transition of its own (activate, removeKey or a
 * heartbeat), and may read the snapshot freely; a listener that throws is caught
 * so one bad observer cannot stop the switch.
 */
@FunctionalInterface
public interface TierListener {
    void onTierChanged(LicenseSnapshot snapshot);
}
