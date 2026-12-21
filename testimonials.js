// Keep multiple testimonials from speaking over one another.
document.querySelectorAll('[data-testimonial-video]').forEach(video => {
  video.addEventListener('play', () => {
    document.querySelectorAll('video').forEach(other => { if (other !== video) other.pause(); });
  });
});
