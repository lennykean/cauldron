import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.net.http.HttpResponse.BodyHandlers;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.stream.Collectors;
import java.util.stream.IntStream;

/** Exceptions, collections, files, threads, processes and connections. */
public class Everything {
    record Person(String name, int age) {}

    static int depth;

    static void down() {
        depth++;
        down();
    }

    static com.sun.net.httpserver.HttpServer serve() throws IOException {
        var server = com.sun.net.httpserver.HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
        server.createContext("/", exchange -> {
            byte[] answer = ("you asked for " + exchange.getRequestURI()).getBytes();
            exchange.sendResponseHeaders(200, answer.length);
            exchange.getResponseBody().write(answer);
            exchange.close();
        });
        server.setExecutor(Executors.newVirtualThreadPerTaskExecutor());
        server.start();
        return server;
    }

    public static void main(String[] arguments) throws Exception {
        // The compiler relies on a signal to find null pointers.
        for (int i = 0; i < 3; i++) {
            try {
                String nothing = i > 5 ? "" : null;
                System.out.println(nothing.length());
            } catch (NullPointerException error) {
                if (i == 0) System.out.println(error.getMessage());
            }
        }
        try {
            down();
        } catch (StackOverflowError error) {
            System.out.println("StackOverflowError " + (depth > 1000));
        }
        try {
            System.out.println(1 / (arguments.length - arguments.length));
        } catch (ArithmeticException error) {
            System.out.println(error.getMessage());
        }

        var people = List.of(new Person("Bob", 25), new Person("Ann", 30), new Person("Cy", 25));
        var byAge = people.stream().collect(Collectors.groupingBy(Person::age, java.util.TreeMap::new, Collectors.counting()));
        System.out.println(byAge);
        System.out.println(IntStream.rangeClosed(1, 1000).parallel().mapToLong(n -> (long) n * n).sum());

        var counter = new AtomicInteger();
        try (var pool = Executors.newFixedThreadPool(4)) {
            for (int i = 0; i < 1000; i++) pool.submit(counter::incrementAndGet);
        }
        try (var pool = Executors.newVirtualThreadPerTaskExecutor()) {
            for (int i = 0; i < 1000; i++) pool.submit(() -> { Thread.sleep(1); return counter.incrementAndGet(); });
        }
        System.out.println(counter);
        var lock = new Object();
        var thread = new Thread(() -> { synchronized (lock) { lock.notifyAll(); } });
        synchronized (lock) {
            thread.start();
            lock.wait();
        }
        thread.join();

        Path file = Files.createTempFile("test", ".txt");
        Files.writeString(file, "one\ntwo\n");
        System.out.println(Files.readAllLines(file) + " " + Files.size(file));
        var process = new ProcessBuilder("sh", "-c", "echo from a shell; exit 3").start();
        System.out.println(new String(process.getInputStream().readAllBytes()).trim() + " " + process.waitFor());

        var server = serve();
        var request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + server.getAddress().getPort() + "/path?a=1")).build();
        HttpResponse<String> answer = HttpClient.newHttpClient().send(request, BodyHandlers.ofString());
        System.out.println(answer.statusCode() + " " + answer.body());
        server.stop(0);

        long kept = 0;
        for (int i = 0; i < 200; i++) kept += new ArrayList<>(IntStream.range(0, 50_000).boxed().toList()).size();
        System.gc();
        System.out.println(kept);
        System.exit(5);
    }
}
