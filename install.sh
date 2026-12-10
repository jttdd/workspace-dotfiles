#!/usr/bin/env bash

set -exuo pipefail

export NONINTERACTIVE=1
export DEBIAN_FRONTEND=noninteractive

# Detect architecture
ARCH=$(uname -m)
case "$ARCH" in
  x86_64)    DEB_ARCH="amd64";  PROTOC_ARCH="x86_64"  ;;
  aarch64)   DEB_ARCH="arm64";  PROTOC_ARCH="aarch_64" ;;
  *) echo "Unsupported architecture: $ARCH"; exit 1 ;;
esac

sudo apt update
sudo apt install -y \
  htop \
  ripgrep \
  protobuf-compiler libprotobuf-dev zlib1g-dev libssl-dev \
  libevent-dev ncurses-dev ncurses-dev build-essential bison pkg-config # tmux dev dependencies

#### Homebrew
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv)"

#### Neovim (from GitHub release)
NVIM_VERSION="v0.11.6"
curl -L "https://github.com/neovim/neovim/releases/download/${NVIM_VERSION}/nvim-linux-${ARCH/aarch64/arm64}.tar.gz" -o nvim-linux-${ARCH/aarch64/arm64}.tar.gz
tar xzf nvim-linux-${ARCH/aarch64/arm64}.tar.gz
sudo rm -rf /opt/nvim
sudo mv nvim-linux-${ARCH/aarch64/arm64} /opt/nvim
sudo ln -sf /opt/nvim/bin/nvim /usr/local/bin/nvim
rm -f nvim-linux-${ARCH/aarch64/arm64}.tar.gz

# Symlink dotfiles to the root within your workspace
DOTFILES_PATH="$HOME/dotfiles"
find $DOTFILES_PATH -type f -path "$DOTFILES_PATH/.*" |
while read df; do
  link=${df/$DOTFILES_PATH/$HOME}
  mkdir -p "$(dirname "$link")"
  ln -sf "$df" "$link"
done


#### protoc
PB_REL="https://github.com/protocolbuffers/protobuf/releases"
curl -LO $PB_REL/download/v30.2/protoc-30.2-linux-${PROTOC_ARCH}.zip
unzip -o protoc-30.2-linux-${PROTOC_ARCH}.zip -d $HOME/.local
rm -f protoc-30.2-linux-${PROTOC_ARCH}.zip


#### Neovim
# https://github.com/junegunn/vim-plug
sh -c 'curl -fLo "${XDG_DATA_HOME:-$HOME/.local/share}"/nvim/site/autoload/plug.vim --create-dirs \
       https://raw.githubusercontent.com/junegunn/vim-plug/master/plug.vim'

mkdir -p ~/.config/nvim
ln -sf ~/.vimrc ~/.config/nvim/init.vim
ln -sfn "$DOTFILES_PATH/.vim/ftplugin" ~/.config/nvim/ftplugin
ln -sfn "$DOTFILES_PATH/.vim/after" ~/.config/nvim/after

mkdir -p ~/.vim
ln -sfn "$DOTFILES_PATH/.vim/ftplugin" ~/.vim/ftplugin
ln -sfn "$DOTFILES_PATH/.vim/after" ~/.vim/after

nvim --headless +PlugInstall +qa

#### Tmux
wget https://github.com/tmux/tmux/releases/download/3.5a/tmux-3.5a.tar.gz
tar xzvf tmux-3.5a.tar.gz
cd tmux-3.5a
./configure
make && sudo make install
cd ..
rm -rf tmux-3.5a.tar.gz tmux-3.5a

mkdir -p ~/.tmux/plugins
if [ ! -d ~/.tmux/plugins/tpm ]; then
  HOME=/foo git clone https://github.com/tmux-plugins/tpm ~/.tmux/plugins/tpm
else
  HOME=/foo git -C ~/.tmux/plugins/tpm pull --ff-only
fi
tmux start-server \; set-environment -g TMUX_PLUGIN_MANAGER_PATH "$HOME/.tmux/plugins/"
~/.tmux/plugins/tpm/bin/install_plugins

#### Mosh 1.4.0 (for OSC52 clipboard support)
# Temporarily use system protoc to avoid version mismatch
mv ~/.local/bin/protoc ~/.local/bin/protoc.backup 2>/dev/null || true
curl -L https://github.com/mobile-shell/mosh/releases/download/mosh-1.4.0/mosh-1.4.0.tar.gz -o mosh-1.4.0.tar.gz
tar xzf mosh-1.4.0.tar.gz
cd mosh-1.4.0
./configure --prefix=/usr/local
make -j$(nproc)
sudo make install
cd ..
rm -rf mosh-1.4.0.tar.gz mosh-1.4.0
mv ~/.local/bin/protoc.backup ~/.local/bin/protoc 2>/dev/null || true

# Start mosh server
mosh-server

#### Fish Shell (already installed)

# https://github.com/sharkdp/fd
curl -L https://github.com/sharkdp/fd/releases/download/v10.2.0/fd_10.2.0_${DEB_ARCH}.deb > fd_10.2.0_${DEB_ARCH}.deb
sudo dpkg -i fd_10.2.0_${DEB_ARCH}.deb
ln -sf $(which fdfind) ~/.local/bin/fd
rm -f fd_10.2.0_${DEB_ARCH}.deb

# https://github.com/sharkdp/bat
curl -L https://github.com/sharkdp/bat/releases/download/v0.25.0/bat_0.25.0_${DEB_ARCH}.deb > bat_0.25.0_${DEB_ARCH}.deb
sudo dpkg -i bat_0.25.0_${DEB_ARCH}.deb
rm -f bat_0.25.0_${DEB_ARCH}.deb

# https://github.com/junegunn/fzf
curl -L https://github.com/junegunn/fzf/releases/download/v0.61.3/fzf-0.61.3-linux_${DEB_ARCH}.tar.gz > fzf-0.61.3-linux_${DEB_ARCH}.tar.gz
tar -xvzf fzf-0.61.3-linux_${DEB_ARCH}.tar.gz
mv fzf ~/.local/bin/fzf
rm -f fzf-0.61.3-linux_${DEB_ARCH}.tar.gz

#### SSH key doesn't seem to be valid at this point and the workspace gitconfig overrides to use SSH. Temporarily override HOME it so we can clone public git repos
#### Base-16
rm -rf ~/.config/base16-shell && HOME=/foo git clone http://github.com/chriskempson/base16-shell.git ~/.config/base16-shell

# change default shell
sudo chsh -s /bin/fish bits

# https://github.com/jorgebucaran/fisher
# https://github.com/PatrickF1/fzf.fish
# https://github.com/jethrokuan/z
fish -c "curl -sL https://raw.githubusercontent.com/jorgebucaran/fisher/main/functions/fisher.fish | source &&
	fisher install jorgebucaran/fisher &&
	fisher install PatrickF1/fzf.fish jethrokuan/z"

mkdir -p ~/.config/fish
ln -sf ~/.fish/config.fish ~/.config/fish/config.fish
if ! rg -qxF 'eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv fish)"' ~/.config/fish/config.fish; then
  echo >> ~/.config/fish/config.fish
  echo 'eval "$(/home/linuxbrew/.linuxbrew/bin/brew shellenv fish)"' >> ~/.config/fish/config.fish
fi

mkdir -p ~/.local/share/fish
ln -sf "$DOTFILES_PATH/fish_history" ~/.local/share/fish/fish_history

#### Claude
mkdir -p ~/.claude
ln -sf "$DOTFILES_PATH/.claude/CLAUDE.md" ~/.claude/CLAUDE.md
ln -sfn "$DOTFILES_PATH/.agents/skills" ~/.claude/skills
mkdir -p ~/.codex
ln -sf "$DOTFILES_PATH/.claude/CLAUDE.md" ~/.codex/AGENTS.md
mkdir -p ~/.agents
ln -sfn "$DOTFILES_PATH/.agents/skills" ~/.agents/skills
mkdir -p ~/.omp/agent
ln -sf "$DOTFILES_PATH/.claude/CLAUDE.md" ~/.omp/agent/AGENTS.md
ln -sfn "$DOTFILES_PATH/omp/extensions" ~/.omp/agent/extensions

#### Git
# --add because workspaces already set multiple include.path values, which a plain set refuses to overwrite.
if ! git config --global --get-all include.path | rg -qxF '~/.gitconfig-ext'; then
  git config --global --add include.path "~/.gitconfig-ext"
fi
git config --global feature.manyFiles true
git config --global index.threads true
git config --global merge.tool nvimdiff
git config --global mergetool.keepBackup false

#### Rust

curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y
source "$HOME/.cargo/env"

rustup component add rust-analyzer

# Install lspmux and start server in background
cargo install lspmux
lspmux server &
disown

#### Cleanup DATADOG_ROOT
if [ -n "${DATADOG_ROOT:-}" ]; then
  echo "Cleaning up unused directories in $DATADOG_ROOT"
  rm -rf "$DATADOG_ROOT/corp-hugo" \
         "$DATADOG_ROOT/documentation" \
         "$DATADOG_ROOT/dogweb" \
         "$DATADOG_ROOT/web-ui" \
         "$DATADOG_ROOT/consul-config" \
         "$DATADOG_ROOT/logs-backend"
fi

#### Update Datadog Tools
export PATH="$HOME/.local/bin:$PATH"
update-tool dd-auth
update-tool dd-gopls

echo "Success"
