package main

import (
	"fmt"

	web "github.com/gin-gonic/gin" // router
	"golang.org/x/text/language"
)

func main() {
	fmt.Println(web.Version, language.English)
}
