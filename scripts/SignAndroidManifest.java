import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Signature;
import java.util.Base64;

class SignAndroidManifest {
    public static void main(String[] args) throws Exception {
        var keystore = KeyStore.getInstance(new File(args[0]), System.getenv("ANDROID_KEYSTORE_PASSWORD").toCharArray());
        var key = (PrivateKey) keystore.getKey(System.getenv("ANDROID_KEY_ALIAS"), System.getenv("ANDROID_KEY_PASSWORD").toCharArray());
        var algorithm = switch (key.getAlgorithm()) {
            case "RSA" -> "SHA256withRSA";
            case "EC" -> "SHA256withECDSA";
            default -> throw new IllegalArgumentException("Unsupported Android signing key algorithm");
        };
        var payload = Files.readAllBytes(Path.of(args[1]));
        var signer = Signature.getInstance(algorithm);
        signer.initSign(key);
        signer.update(payload);
        var encoder = Base64.getEncoder();
        Files.writeString(Path.of(args[2]), "{\"payload\":\"" + encoder.encodeToString(payload) +
                "\",\"signature\":\"" + encoder.encodeToString(signer.sign()) + "\"}\n", StandardCharsets.UTF_8);
    }
}
