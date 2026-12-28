# TCP, HTTP and TLS over the loopback device.
require "socket"
require "net/http"
require "openssl"

server = TCPServer.new("127.0.0.1", 0)
port = server.addr[1]
Thread.new do
  loop do
    Thread.new(server.accept) do |client|
      request = client.gets
      length = 0
      while (line = client.gets.chomp) != ""
        length = line[/\d+/].to_i if line.start_with?("Content-Length", "content-length")
      end
      body = client.read(length)
      answer = "#{request.split[0, 2].join(' ')} #{body}"
      client.write "HTTP/1.1 200 OK\r\nContent-Length: #{answer.bytesize}\r\nConnection: close\r\n\r\n#{answer}"
      client.close
    end
  end
end
puts Net::HTTP.get(URI("http://127.0.0.1:#{port}/path?a=1"))
puts Net::HTTP.post(URI("http://127.0.0.1:#{port}/"), "the body").body
puts 20.times.map { |i| Thread.new { Net::HTTP.get(URI("http://127.0.0.1:#{port}/#{i}")) } }.map(&:value).uniq.size
begin
  TCPSocket.new("127.0.0.1", 1)
rescue SystemCallError => error
  puts error.class
end
left, right = UNIXSocket.pair
left.write "pair"
left.close
puts right.read, IO.select([right], nil, nil, 0).inspect.size > 2

key = OpenSSL::PKey::EC.generate("prime256v1")
certificate = OpenSSL::X509::Certificate.new
certificate.version = 2
certificate.serial = 1
certificate.subject = certificate.issuer = OpenSSL::X509::Name.parse("/CN=localhost")
certificate.public_key = key
certificate.not_before = Time.now - 60
certificate.not_after = Time.now + 3600
certificate.sign(key, "SHA256")
context = OpenSSL::SSL::SSLContext.new
context.cert, context.key = certificate, key
secure = OpenSSL::SSL::SSLServer.new(TCPServer.new("127.0.0.1", 0), context)
Thread.new { client = secure.accept; client.puts "secret #{client.gets}"; client.close }
client = OpenSSL::SSL::SSLSocket.new(TCPSocket.new("127.0.0.1", secure.addr[1]))
client.connect
client.puts "question"
puts client.gets, client.ssl_version, client.peer_cert.subject
