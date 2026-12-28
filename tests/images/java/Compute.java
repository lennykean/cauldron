import java.util.HashMap;

/** Loops that the JIT compiler takes over while they run. */
public class Compute {
    static int fib(int n) {
        return n < 2 ? n : fib(n - 1) + fib(n - 2);
    }

    public static void main(String[] arguments) {
        System.out.println(fib(35));
        double sum = 0;
        for (int i = 1; i < 20_000_000; i++) sum += 1.0 / i;
        System.out.printf("%.6f%n", sum);
        var counts = new HashMap<String, Integer>();
        for (int i = 0; i < 1_000_000; i++) counts.merge("key" + i % 1000, 1, Integer::sum);
        System.out.println(counts.size() + " " + counts.get("key7"));
    }
}
