package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.net.ConnectException;
import java.net.SocketTimeoutException;
import org.junit.Test;

public class MissingSdkRepositoryActionTest {

    @Test
    public void recognizesModuleNotFoundFailure() {
        RuntimeException notFound = new RuntimeException(
                "Could not find com.github.risyadul.Lionscope:lionscope:0.14.0.\nSearched in the following locations:");
        assertTrue(MissingSdkRepositoryAction.isModuleNotFoundFailure(notFound));
    }

    @Test
    public void doesNotBlameMissingRepositoryForOfflineCacheMiss() {
        RuntimeException offline = new RuntimeException(
                "No cached version of com.github.risyadul.Lionscope:lionscope:0.14.0 available for offline mode.");
        assertFalse(MissingSdkRepositoryAction.isModuleNotFoundFailure(offline));
    }

    @Test
    public void doesNotBlameMissingRepositoryForNetworkTimeoutOrServerError() {
        RuntimeException timeout = new RuntimeException(
                "Could not find com.github.risyadul.Lionscope:lionscope:0.14.0.",
                new SocketTimeoutException("Read timed out"));
        assertFalse(MissingSdkRepositoryAction.isModuleNotFoundFailure(timeout));

        RuntimeException refused = new RuntimeException(
                "Could not resolve com.github.risyadul.Lionscope:lionscope:0.14.0.",
                new ConnectException("Connection refused"));
        assertFalse(MissingSdkRepositoryAction.isModuleNotFoundFailure(refused));

        RuntimeException http503 = new RuntimeException(
                "Could not GET 'https://jitpack.io/com/github/risyadul/Lionscope/lionscope/0.14.0/lionscope-0.14.0.pom'. Received status code 503 from server");
        assertFalse(MissingSdkRepositoryAction.isModuleNotFoundFailure(http503));
    }
}
