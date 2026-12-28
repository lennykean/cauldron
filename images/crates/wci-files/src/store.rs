use wci_file_system::{Error, Input, Output, Place, Result};

/// An open file in the host's storage. It closes when it is dropped.
///
/// It can be shared between threads. In a browser, a store is just a number, and each worker has its
/// own open file behind it.
pub trait Store {
    /// Fills the buffer. Returns fewer bytes only at the end of the store.
    fn read(&self, position: u64, to: &mut [u8]) -> Result<usize>;
    fn write(&self, position: u64, from: &[u8]) -> Result<()>;
    fn size(&self) -> Result<u64>;
    fn resize(&self, size: u64) -> Result<()>;
    /// Returns when everything written so far is safe, also if the PC loses power.
    fn flush(&self) -> Result<()>;

    /// Like `read`, for a buffer in another memory. See [`Place::Elsewhere`].
    fn read_elsewhere(&self, _position: u64, _to: u32, _len: usize) -> Result<usize> {
        Err(Error::NOT_SUPPORTED)
    }

    /// Like `write`, for data in another memory.
    fn write_elsewhere(&self, _position: u64, _from: u32, _len: usize) -> Result<()> {
        Err(Error::NOT_SUPPORTED)
    }

    // Some stores write later. The next four are for them, and all others can ignore them.

    /// Comes before every change to the file system, while nobody else has to wait for this thread.
    /// If too much is not written yet, this waits until the storage has caught up.
    fn prepare(&self) -> Result<()> {
        Ok(())
    }

    /// Makes sure that everything written so far reaches the storage before anything that is written
    /// to the other store of the file system after this.
    fn hand_over(&self) -> Result<()> {
        Ok(())
    }

    /// Makes sure that everything written so far is safe before anything that is written after this
    /// to one of the two stores. Returns whether it is safe already.
    fn fence(&self) -> Result<bool> {
        self.flush().map(|()| true)
    }

    /// Nobody needs anything from here on, once everything is safe that was written so far. Then the
    /// store can become shorter. It does not matter if that fails.
    fn shrink(&self, _size: u64) {}

    /// Nobody needs these bytes any more. What they are after this does not matter.
    fn discard(&self, _position: u64, _len: u64) {}
}

/// Reads straight into a buffer, wherever it is. Returns how many bytes there were.
pub(crate) fn read_to(
    store: &impl Store,
    position: u64,
    to: &mut dyn Output,
    len: usize,
) -> Result<usize> {
    let mut done = 0;
    while done < len {
        let position = position + done as u64;
        let (wanted, read) = match to.place() {
            Place::Here(buffer) => {
                let wanted = buffer.len().min(len - done);
                (wanted, store.read(position, &mut buffer[..wanted])?)
            }
            Place::Elsewhere { address, len: room } => {
                let wanted = room.min(len - done);
                match store.read_elsewhere(position, address, wanted) {
                    Err(Error::NOT_SUPPORTED) => {
                        return Ok(done + read_in_steps(store, position, to, len - done)?);
                    }
                    read => (wanted, read?),
                }
            }
        };
        to.advance(read);
        done += read;
        if read < wanted {
            break;
        }
    }
    Ok(done)
}

/// For storage that cannot reach the buffer.
fn read_in_steps(
    store: &impl Store,
    position: u64,
    to: &mut dyn Output,
    len: usize,
) -> Result<usize> {
    let mut buffer = [0; 4096];
    let mut done = 0;
    while done < len {
        let wanted = (len - done).min(buffer.len());
        let read = store.read(position + done as u64, &mut buffer[..wanted])?;
        to.write(&buffer[..read])?;
        done += read;
        if read < wanted {
            break;
        }
    }
    Ok(done)
}

/// Writes straight from a buffer, wherever it is. Returns how many bytes that was. It only fails if
/// there was not even one.
pub(crate) fn write_from(
    store: &impl Store,
    position: u64,
    from: &mut dyn Input,
    len: usize,
) -> Result<usize> {
    let mut done = 0;
    while done < len {
        match write_piece(store, position + done as u64, from, len - done) {
            Ok(written) => done += written,
            Err(_) if done > 0 => break,
            Err(error) => return Err(error),
        }
    }
    Ok(done)
}

/// Writes what is in one place of the buffer.
fn write_piece(
    store: &impl Store,
    position: u64,
    from: &mut dyn Input,
    len: usize,
) -> Result<usize> {
    let (written, result) = match from.place() {
        Place::Here(data) => {
            let len = len.min(data.len());
            (len, store.write(position, &data[..len]))
        }
        Place::Elsewhere { address, len: left } => {
            let len = len.min(left);
            (len, store.write_elsewhere(position, address, len))
        }
    };
    if result == Err(Error::NOT_SUPPORTED) {
        // This storage cannot reach the buffer.
        let mut buffer = [0; 4096];
        let len = len.min(buffer.len());
        from.read(&mut buffer[..len])?;
        return store.write(position, &buffer[..len]).map(|()| len);
    }
    result?;
    from.advance(written);
    Ok(written)
}
