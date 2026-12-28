import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.concurrent.CyclicBarrier;

/** Fills many megabytes and looks whether they are right. Then many threads run at the same time. */
public class Large {
    public static void main(String[] arguments) throws Exception {
        int megabytes = Integer.parseInt(arguments[0]), count = Integer.parseInt(arguments[1]);
        List<long[]> parts = new ArrayList<>();
        for (int i = 0; i < megabytes; i++) {
            long[] part = new long[(1 << 17) - 2];
            Arrays.fill(part, i * 31L);
            parts.add(part);
        }
        long wrong = 0;
        for (int i = 0; i < megabytes; i++) {
            for (long value : parts.get(i)) if (value != i * 31L) wrong++;
        }
        System.out.println(megabytes + " MB, wrong: " + wrong);

        int[] sums = new int[count];
        Thread[] threads = new Thread[count];
        CyclicBarrier barrier = new CyclicBarrier(count);
        for (int t = 0; t < count; t++) {
            int number = t;
            threads[t] = new Thread(() -> sums[number] = countWords(barrier));
            threads[t].start();
        }
        for (Thread thread : threads) thread.join();
        System.out.println(count + " threads, sum: " + Arrays.stream(sums).sum());
    }

    private static int countWords(CyclicBarrier barrier) {
        try {
            barrier.await();
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
        var counts = new HashMap<String, Integer>();
        for (int i = 0; i < 2000; i++) counts.merge("word " + i % 100, 1, Integer::sum);
        return counts.values().stream().mapToInt(Integer::intValue).sum();
    }
}
