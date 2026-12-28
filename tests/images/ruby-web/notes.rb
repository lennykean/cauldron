# A small notebook: a page for people, JSON for programs, and SQLite behind both.
require "json"
require "sinatra/base"
require "sqlite3"

class Notes < Sinatra::Base
  enable :sessions
  set :session_secret, "0123456789abcdef" * 4
  set :host_authorization, { permitted_hosts: [] }

  # Each thread of the server has a connection of its own.
  def db
    Thread.current[:db] ||= SQLite3::Database.new("/tmp/notes.db", results_as_hash: true).tap do |db|
      db.busy_timeout = 20_000
      db.journal_mode = "wal"
      db.execute "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, author TEXT NOT NULL, text TEXT NOT NULL)"
    end
  end

  def answer(value, status = 200)
    content_type :json
    halt status, "#{value.to_json}\n"
  end

  before "/notes*" do
    answer({ error: "who are you?" }, 401) if request.post? && !session[:name]
  end

  get "/" do
    @notes = db.execute("SELECT author, text FROM notes ORDER BY text LIMIT 3")
    erb :index
  end

  post "/login" do
    session[:name] = params["name"]
    answer({ welcome: params["name"] })
  end

  post "/notes" do
    text = request.media_type == "application/json" ? JSON.parse(request.body.read)["text"] : params["text"]
    db.execute("INSERT INTO notes (author, text) VALUES (?, ?)", [session[:name], text])
    answer({ added: true }, 201)
  end

  get "/notes" do
    notes = db.execute("SELECT author, text FROM notes ORDER BY text")
    answer({ count: notes.size, first: notes.first, last: notes.last })
  end

  post "/upload" do
    file = params["file"]
    answer({ name: file["filename"], size: file["tempfile"].size, sha1: Digest::SHA1.file(file["tempfile"].path).hexdigest })
  end

  # Sends lines while it makes them.
  get "/countdown" do
    stream { |out| 3.downto(1) { |n| out << "#{n}\n"; sleep 0.05 } }
  end

  not_found { answer({ error: "there is no #{request.path}" }, 404) }
end
