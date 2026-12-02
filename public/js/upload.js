const { createApp } = Vue;

createApp({
  data() {
    return {
      isCheckingAuth: true,
      isAuthenticated: false,
      user: "",
      role: "",
      message: "",
      messageIsError: false,
      gamesList: [],
      selectedId: "",
      type: "cocos-js",
      name: "",
      searchQuery: "",
      file: null,
      fileName: "",
      isUploading: false,
      showPlayableModal: false,
      playableFormat: "single-html",
      playableInfo: null,
      isCheckingPlayable: false,
    };
  },
  computed: {
    isAdmin() {
      return this.isAuthenticated && this.role === "admin";
    },
    filteredGames() {
      const query = this.searchQuery.trim().toLowerCase();
      if (!query) return this.gamesList;
      return this.gamesList.filter((item) =>
        String(item.name || "").toLowerCase().includes(query)
      );
    },
    selectedGame() {
      if (!this.selectedId) return null;
      return this.gamesList.find((item) => item._id === this.selectedId) || null;
    },
    isCanTest() {
      return Boolean(this.selectedGame);
    },
    isCanDelete() {
      return Boolean(this.selectedGame && this.isAdmin);
    },
  },
  watch: {
    selectedId() {
      // Đóng modal playable nếu đổi sang game khác
      if (this.showPlayableModal) {
        this.playableInfo = null;
        if (this.selectedGame) {
          this.checkPlayableInfo();
        } else {
          this.showPlayableModal = false;
        }
      }
    },
    filteredGames(newList) {
      if (this.selectedId && !newList.some((g) => g._id === this.selectedId)) {
        this.selectedId = "";
      }
    },
  },
  async created() {
    await this.checkSession();
  },
  methods: {
    setMessage(text, isError = false) {
      this.message = text;
      this.messageIsError = isError;
    },
    async checkSession() {
      this.isCheckingAuth = true;
      try {
        const res = await fetch("/auth/me", { credentials: "same-origin" });
        if (!res.ok) {
          this.isAuthenticated = false;
          this.user = "";
          this.role = "";
          return;
        }
        const data = await res.json();
        this.isAuthenticated = Boolean(data.authenticated);
        this.user = data.name || "";
        this.role = data.role || "";
        if (this.isAuthenticated) {
          await this.loadGames();
        }
      } catch (err) {
        console.error("Session check error:", err);
        this.isAuthenticated = false;
      } finally {
        this.isCheckingAuth = false;
      }
    },
    async logout() {
      try {
        await fetch("/logout", {
          method: "POST",
          credentials: "same-origin",
        });
      } finally {
        window.location.replace("/login.html");
      }
    },
    async loadGames() {
      try {
        const response = await fetch("/games", { credentials: "same-origin" });
        if (response.status === 401) {
          this.isAuthenticated = false;
          return;
        }
        const data = await response.json();
        if (!response.ok) {
          this.setMessage(data.error || "Không thể tải danh sách game.", true);
          return;
        }
        this.gamesList = Array.isArray(data) ? data : [];
      } catch (err) {
        console.error("Load games error:", err);
        this.setMessage("Lỗi kết nối khi tải danh sách game.", true);
      }
    },
    testGame() {
      if (!this.selectedGame) return;
      const url = `/testGame?selected=${encodeURIComponent(this.selectedGame._id)}`;
      const newTab = window.open(url, "_blank", "noopener");
      if (newTab) {
        newTab.focus();
      } else {
        this.setMessage("Trình duyệt đang chặn cửa sổ bật lên (popup). Vui lòng cho phép popup để mở game.", true);
      }
    },
    async uploadGame() {
      if (!this.file) {
        alert("Vui lòng chọn tệp nén (.zip) để tải lên.");
        return;
      }

      const trimmedName = this.name.trim();
      if (!trimmedName) {
        alert("Vui lòng nhập tên trò chơi.");
        return;
      }

      const formData = new FormData();
      formData.append("file", this.file, `${trimmedName}.zip`);
      formData.append("type", this.type);
      formData.append("name", trimmedName);

      this.isUploading = true;
      this.setMessage("", false);

      try {
        const response = await fetch("/upload_game", {
          method: "POST",
          credentials: "same-origin",
          body: formData,
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          this.setMessage(data.error || "Có lỗi khi tải tệp lên.", true);
          return;
        }

        this.setMessage(data.message || "Upload thành công.", false);
        this.name = "";
        this.file = null;
        this.fileName = "";
        if (this.$refs.file) {
          this.$refs.file.value = "";
        }
        await this.loadGames();
      } catch (err) {
        console.error("Upload error:", err);
        this.setMessage("Không thể kết nối tới máy chủ khi tải tệp.", true);
      } finally {
        this.isUploading = false;
      }
    },
    async deleteGame() {
      if (!this.selectedGame || !this.isAdmin) return;
      const target = this.selectedGame;
      if (!confirm(`Bạn có chắc muốn xóa trò chơi "${target.name}" không?`)) {
        return;
      }

      try {
        const response = await fetch(
          `/games?id=${encodeURIComponent(target._id)}`,
          {
            method: "DELETE",
            credentials: "same-origin",
          }
        );

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
          this.setMessage(data.error || "Không thể xóa trò chơi.", true);
          return;
        }

        this.setMessage(`Đã xóa trò chơi "${target.name}" thành công.`, false);
        this.selectedId = "";
        this.showPlayableModal = false;
        this.playableInfo = null;
        await this.loadGames();
      } catch (err) {
        console.error("Delete game error:", err);
        this.setMessage("Lỗi kết nối khi xóa trò chơi.", true);
      }
    },
    async openPlayableModal() {
      if (!this.selectedGame) return;
      this.showPlayableModal = true;
      await this.checkPlayableInfo();
    },
    async checkPlayableInfo() {
      if (!this.selectedGame) return;
      const target = this.selectedGame;
      this.isCheckingPlayable = true;
      this.playableInfo = null;

      try {
        const response = await fetch(
          `/export-playable-info?id=${encodeURIComponent(target._id)}&format=${encodeURIComponent(this.playableFormat)}`,
          { credentials: "same-origin" }
        );
        const data = await response.json().catch(() => ({}));
        if (response.ok) {
          this.playableInfo = data;
        } else {
          this.setMessage(data.error || "Lỗi khi kiểm tra thông tin Playable Ad.", true);
        }
      } catch (error) {
        console.error(error);
        this.setMessage("Có lỗi xảy ra khi tính toán dung lượng Playable Ad.", true);
      } finally {
        this.isCheckingPlayable = false;
      }
    },
    downloadPlayableAd() {
      if (!this.selectedGame) return;
      const downloadUrl = `/export-playable?id=${encodeURIComponent(this.selectedGame._id)}&format=${encodeURIComponent(this.playableFormat)}`;
      window.open(downloadUrl, "_blank", "noopener");
    },
    handleFileUpload() {
      const selectedFile = this.$refs.file && this.$refs.file.files[0];
      if (selectedFile) {
        this.file = selectedFile;
        this.fileName = selectedFile.name;
      } else {
        this.file = null;
        this.fileName = "";
      }
    },
  },
}).mount("#app");
