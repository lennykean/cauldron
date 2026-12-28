using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading.Channels;

switch (args.FirstOrDefault())
{
    case "everything": await Everything.Run(); return 5;
    case "compute": Compute.Run(); return 0;
    case "crash": throw new InvalidOperationException("nobody catches this");
    default: Console.WriteLine($"hello from .NET {Environment.Version.Major}, {string.Join('+', args)}"); return 0;
}

/// <summary>Exceptions, threads, files, processes and connections.</summary>
static class Everything
{
    record Person(string Name, int Age);

    public static async Task Run()
    {
        // The compiler relies on a signal to find null references.
        try { Console.WriteLine(((Person?)null)!.Name); }
        catch (NullReferenceException) { Console.WriteLine("null reference"); }
        try { Console.WriteLine(1 / (Environment.ProcessId - Environment.ProcessId)); }
        catch (DivideByZeroException error) { Console.WriteLine(error.Message); }

        var people = new[] { new Person("Bob", 25), new Person("Ann", 30), new Person("Cy", 25) };
        Console.WriteLine(string.Join(" ", people.GroupBy(p => p.Age).OrderBy(g => g.Key).Select(g => $"{g.Key}:{g.Count()}")));
        Console.WriteLine(JsonSerializer.Serialize(JsonSerializer.Deserialize<Person[]>(JsonSerializer.Serialize(people))![1]));
        Console.WriteLine(Regex.Replace("a1b22", @"(\d+)", m => $"<{m.Value}>", RegexOptions.Compiled));

        long total = 0;
        Parallel.For(0, 1000, n => Interlocked.Add(ref total, n));
        Console.WriteLine(total);
        var channel = Channel.CreateBounded<int>(3);
        var writer = Task.Run(async () => { for (var i = 0; i < 100; i++) await channel.Writer.WriteAsync(i); channel.Writer.Complete(); });
        var sum = 0;
        await foreach (var n in channel.Reader.ReadAllAsync()) sum += n;
        await writer;
        Console.WriteLine(sum);
        using var cancel = new CancellationTokenSource(20);
        try { await Task.Delay(-1, cancel.Token); }
        catch (OperationCanceledException) { Console.WriteLine("cancelled"); }
        var threads = Enumerable.Range(0, 8).Select(_ => new Thread(() => { lock (people) total++; })).ToList();
        threads.ForEach(t => t.Start());
        threads.ForEach(t => t.Join());
        Console.WriteLine(total);

        await File.WriteAllLinesAsync("/tmp/file", ["one", "two"]);
        Console.WriteLine($"{string.Join(',', File.ReadLines("/tmp/file"))} {new FileInfo("/tmp/file").Length} {File.Exists("/nothing")}");
        using var process = Process.Start(new ProcessStartInfo("sh", ["-c", "tr a-z A-Z; exit 3"]) { RedirectStandardInput = true, RedirectStandardOutput = true })!;
        process.StandardInput.Write("through a shell");
        process.StandardInput.Close();
        Console.WriteLine($"{await process.StandardOutput.ReadToEndAsync()} {process.WaitForExit(-1)} {process.ExitCode}");

        using var listener = new HttpListener();
        listener.Prefixes.Add("http://127.0.0.1:8080/");
        listener.Start();
        var server = Task.Run(async () =>
        {
            var context = await listener.GetContextAsync();
            await context.Response.OutputStream.WriteAsync(Encoding.UTF8.GetBytes($"you asked for {context.Request.RawUrl}"));
            context.Response.Close();
        });
        using var client = new HttpClient();
        Console.WriteLine(await client.GetStringAsync("http://127.0.0.1:8080/path?a=1"));
        await server;
        try { await client.GetStringAsync("http://127.0.0.1:1/"); }
        catch (HttpRequestException error) { Console.WriteLine((error.InnerException as SocketException)?.SocketErrorCode); }

        var got = new TaskCompletionSource();
        using var signal = PosixSignalRegistration.Create(PosixSignal.SIGHUP, _ => got.SetResult());
        Process.Start("kill", ["-HUP", $"{Environment.ProcessId}"]).WaitForExit();
        await got.Task;
        Console.WriteLine("got SIGHUP");

        for (var i = 0; i < 300; i++) GC.KeepAlive(new byte[1_000_000]);
        GC.Collect();
        Console.WriteLine(GC.CollectionCount(0) > 0);
        Console.WriteLine($"{RuntimeInformation.RuntimeIdentifier} {Environment.OSVersion.Platform} {Path.GetTempPath()} {Environment.UserName}");
    }
}

/// <summary>Loops that the runtime compiles again when it sees that they run often.</summary>
static class Compute
{
    static int Fib(int n) => n < 2 ? n : Fib(n - 1) + Fib(n - 2);

    public static void Run()
    {
        Console.WriteLine(Fib(35));
        double sum = 0;
        for (var i = 1; i < 20_000_000; i++) sum += 1.0 / i;
        Console.WriteLine($"{sum:F6}");
        var counts = new Dictionary<string, int>();
        for (var i = 0; i < 1_000_000; i++) counts[$"key{i % 1000}"] = counts.GetValueOrDefault($"key{i % 1000}") + 1;
        Console.WriteLine($"{counts.Count} {counts["key7"]}");
    }
}
