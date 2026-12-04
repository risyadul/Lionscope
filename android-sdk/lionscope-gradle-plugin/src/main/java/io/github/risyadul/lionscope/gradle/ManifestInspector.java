package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilder;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.parsers.ParserConfigurationException;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;
import org.xml.sax.SAXException;

/**
 * Inspects a merged {@code AndroidManifest.xml} for {@code io.github.risyadul.lionscope.LionscopeInitializer}.
 */
final class ManifestInspector {

    static final String ANDROID_NS = "http://schemas.android.com/apk/res/android";
    static final String TOOLS_NS = "http://schemas.android.com/tools";
    static final String INITIALIZATION_PROVIDER = "androidx.startup.InitializationProvider";
    static final String LIONSCOPE_INITIALIZER = "io.github.risyadul.lionscope.LionscopeInitializer";
    static final String STARTUP_VALUE = "androidx.startup";

    private ManifestInspector() {}

    /**
     * Returns {@code true} if the merged manifest contains any active {@code LionscopeInitializer} entry
     * (used by the release check to reject leaked debug initialization).
     *
     * @param manifestPath path to the merged manifest
     * @return {@code true} if an active {@code LionscopeInitializer} entry is present
     * @throws IOException if the manifest cannot be parsed
     */
    static boolean hasAnyLionscopeInitializerEntry(Path manifestPath) throws IOException {
        Document doc = parse(manifestPath);
        NodeList metaData = doc.getElementsByTagName("meta-data");
        for (int i = 0; i < metaData.getLength(); i++) {
            Element el = (Element) metaData.item(i);
            if (isRemoved(el)) {
                continue;
            }
            if (LIONSCOPE_INITIALIZER.equals(androidAttr(el, "name"))) {
                return true;
            }
        }
        return false;
    }

    /**
     * Returns {@code true} if the merged manifest contains an active {@code InitializationProvider}
     * with an active {@code LionscopeInitializer} meta-data entry (used to warn on instrumented builds
     * when the app removed the initializer).
     *
     * @param manifestPath path to the merged manifest
     * @return {@code true} if {@code LionscopeInitializer} is wired under {@code InitializationProvider}
     * @throws IOException if the manifest cannot be parsed
     */
    static boolean hasActiveStartupInitializer(Path manifestPath) throws IOException {
        Document doc = parse(manifestPath);
        NodeList providers = doc.getElementsByTagName("provider");
        for (int i = 0; i < providers.getLength(); i++) {
            Element provider = (Element) providers.item(i);
            if (isRemoved(provider)) {
                continue;
            }
            if (!INITIALIZATION_PROVIDER.equals(androidAttr(provider, "name"))) {
                continue;
            }
            NodeList children = provider.getChildNodes();
            for (int j = 0; j < children.getLength(); j++) {
                Node child = children.item(j);
                if (child.getNodeType() != Node.ELEMENT_NODE) {
                    continue;
                }
                Element el = (Element) child;
                if (!"meta-data".equals(el.getTagName()) || isRemoved(el)) {
                    continue;
                }
                if (LIONSCOPE_INITIALIZER.equals(androidAttr(el, "name"))
                        && STARTUP_VALUE.equals(androidAttr(el, "value"))) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Resolves the application's main process name from a merged {@code AndroidManifest.xml}.
     *
     * <p>Follows Android's {@code android:process} rules:
     * <ul>
     *   <li>If {@code <application android:process>} is omitted or blank, the main process name is the
     *       manifest's {@code package} (falling back to {@code fallbackApplicationId}).</li>
     *   <li>If {@code android:process} starts with {@code ':'}, it is appended to the package name
     *       (e.g. {@code com.example.app:main}).</li>
     *   <li>Otherwise the explicit {@code android:process} value is used as-is.</li>
     * </ul>
     *
     * @param manifestPath path to the merged manifest
     * @param fallbackApplicationId fallback application ID when the manifest has no {@code package} attribute
     * @return resolved main process name (never {@code null})
     * @throws IOException if the manifest cannot be parsed
     */
    static String resolveMainProcessName(Path manifestPath, String fallbackApplicationId) throws IOException {
        Document doc = parse(manifestPath);
        Element root = doc.getDocumentElement();
        String manifestPackage = root == null ? "" : root.getAttribute("package");
        if (manifestPackage == null || manifestPackage.trim().isEmpty()) {
            manifestPackage = fallbackApplicationId == null ? "" : fallbackApplicationId.trim();
        } else {
            manifestPackage = manifestPackage.trim();
        }

        NodeList apps = doc.getElementsByTagName("application");
        if (apps.getLength() > 0) {
            Element app = (Element) apps.item(0);
            String processAttr = androidAttr(app, "process");
            if (processAttr != null && !processAttr.trim().isEmpty()) {
                String trimmed = processAttr.trim();
                if (trimmed.startsWith(":")) {
                    return manifestPackage + trimmed;
                }
                return trimmed;
            }
        }
        return manifestPackage;
    }

    private static boolean isRemoved(Element element) {
        String toolsNode = element.getAttributeNS(TOOLS_NS, "node");
        if (toolsNode == null || toolsNode.isEmpty()) {
            toolsNode = element.getAttribute("tools:node");
        }
        return "remove".equals(toolsNode) || "removeAll".equals(toolsNode);
    }

    private static String androidAttr(Element element, String localName) {
        String val = element.getAttributeNS(ANDROID_NS, localName);
        if (val != null && !val.isEmpty()) {
            return val;
        }
        return element.getAttribute("android:" + localName);
    }

    private static Document parse(Path manifestPath) throws IOException {
        try {
            DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
            factory.setNamespaceAware(true);
            factory.setFeature(XMLConstants.FEATURE_SECURE_PROCESSING, true);
            factory.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
            factory.setFeature("http://xml.org/sax/features/external-general-entities", false);
            factory.setFeature("http://xml.org/sax/features/external-parameter-entities", false);
            factory.setExpandEntityReferences(false);
            DocumentBuilder builder = factory.newDocumentBuilder();
            try (InputStream in = Files.newInputStream(manifestPath)) {
                return builder.parse(in);
            }
        } catch (ParserConfigurationException | SAXException e) {
            throw new IOException("Failed to parse merged manifest: " + manifestPath, e);
        }
    }
}
