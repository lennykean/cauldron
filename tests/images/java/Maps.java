import java.nio.MappedByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.channels.FileChannel.MapMode;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/** Maps the file with Java's own classes many times and looks at all of these mappings. */
public class Maps {
    public static void main(String[] arguments) throws Exception {
        int count = Integer.parseInt(arguments[0]), different = 0;
        try (FileChannel file = FileChannel.open(Path.of(System.getProperty("java.home"), "lib", "modules"))) {
            List<MappedByteBuffer> all = new ArrayList<>();
            for (int i = 0; i < count; i++) all.add(file.map(MapMode.READ_ONLY, 0, file.size()));
            for (MappedByteBuffer one : all) {
                for (int at = 0; at < one.limit(); at += 1 << 20) {
                    if (one.get(at) != all.get(0).get(at)) different++;
                }
            }
        }
        System.out.println(count + " mappings, different: " + different);
    }
}
