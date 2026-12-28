FROM nginx:alpine
LABEL org.opencontainers.image.title="A page"
COPY default.conf /etc/nginx/conf.d/
COPY index.html style.css /usr/share/nginx/html/
RUN nginx -t
